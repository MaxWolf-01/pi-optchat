import { randomUUID } from 'node:crypto';
import { closeSync, createReadStream, fsyncSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { dirname } from 'node:path';
import type { Children } from '../agents.ts';
import { record } from '../core/cache.ts';
import { isActiveRun, type RunInfo } from '../run-record.ts';
import { drain, send, type Transcript } from './protocol.ts';

/** Worker: stream bytes, not lines. A single Pi entry (e.g. an image) can exceed the frame limit. */
export async function streamTranscript(socket: Socket, id: string, current: () => RunInfo | undefined) {
  const run = current();
  if (run?.sessionFile && !isActiveRun(run)) {
    try {
      for await (const chunk of createReadStream(run.sessionFile, { highWaterMark: 256 * 1024 })) {
        if (!socket.writable) return;
        if (current() !== run) throw new Error('Run changed during transfer.');
        if (send(socket, { kind: 'transcript', id, data: chunk.toString('base64') }) === false) await drain(socket);
      }
    } catch (error) {
      // The file can disappear between projection and open. Never publish a partial read as a success.
      if (!record(error) || error.code !== 'ENOENT' || error.syscall !== 'open') {
        send(socket, { kind: 'transcript', id, error: String(error) }); return;
      }
    }
  }
  send(socket, { kind: 'transcript', id });
}

/** Home: one download per link. A dropped link discards the unfinished copy; the next snapshot queues it again. */
export class TranscriptPulls {
  private readonly queued = new Set<string>();
  private current?: { run: RunInfo; part: string; fd?: number; discarded?: boolean };
  constructor(private readonly socket: Socket, private readonly children: Children, private readonly warn: (message: string) => void) {
    socket.once('close', () => this.discard());
  }
  get busy() { return !!this.current || this.queued.size > 0; }
  private discard() {
    const pull = this.current;
    if (!pull || pull.discarded) return;
    // Still drain frames up to this pull's terminator, even if the copy failed or was superseded.
    pull.discarded = true;
    try {
      try { if (pull.fd !== undefined) closeSync(pull.fd); }
      finally { rmSync(pull.part, { force: true, maxRetries: 3 }); }
    } catch (error) { this.warn(`Could not discard remote transcript ${pull.run.id}: ${String(error)}`); }
  }
  drop(id: string) {
    this.queued.delete(id);
    if (this.current?.run.id === id) this.discard();
  }
  observe(run: RunInfo) {
    if (run.sessionFile || isActiveRun(run)) this.drop(run.id);
    else this.queued.add(run.id);
  }
  next() {
    if (this.current) return;
    for (const id of this.queued) {
      this.queued.delete(id);
      const run = this.children.history.records.get(id);
      if (!run || run.sessionFile || isActiveRun(run)) continue;
      this.current = { run, part: `${this.children.remoteTranscriptFile(id)}.${randomUUID()}.part` };
      send(this.socket, { kind: 'pull', id }); return;
    }
  }
  receive({ id, data, error }: Transcript) {
    if (!this.current || this.current.run.id !== id) throw new Error('Unexpected transcript chunk.');
    const pull = this.current, { run, part } = pull;
    try {
      if (pull.discarded) return;
      if (data !== undefined) {
        const bytes = Buffer.from(data, 'base64');
        if (!bytes.length) return;
        if (pull.fd === undefined) {
          mkdirSync(dirname(part), { recursive: true, mode: 0o700 });
          pull.fd = openSync(part, 'wx', 0o600);
        }
        // One bounded write per frame: the socket cannot queue more work while the disk is behind.
        writeFileSync(pull.fd, bytes);
        return;
      }
      // A delete or resume may have overtaken the transfer. Never publish an earlier finish as the new one.
      const latest = this.children.history.records.get(id);
      if (!latest || latest.started !== run.started || latest.ended !== run.ended || isActiveRun(latest)) return this.discard();
      if (error !== undefined) throw new Error(error);
      if (pull.fd !== undefined) {
        fsyncSync(pull.fd);
        const fd = pull.fd;
        pull.fd = undefined;
        closeSync(fd);
        this.children.keepRemoteTranscript(latest, part);
      }
    } catch (cause) {
      this.discard();
      this.warn(`Could not keep remote transcript ${id}: ${String(cause)}`);
    } finally {
      if (data === undefined) {
        this.current = undefined;
        this.next();
      }
    }
  }
}
