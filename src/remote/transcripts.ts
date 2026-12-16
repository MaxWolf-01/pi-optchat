import { createReadStream } from 'node:fs';
import type { Socket } from 'node:net';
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
  private current?: { run: RunInfo; chunks: Buffer[] };
  constructor(private readonly socket: Socket, private readonly children: Children, private readonly warn: (message: string) => void) {}
  get busy() { return !!this.current || this.queued.size > 0; }
  drop(id: string) { this.queued.delete(id); }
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
      this.current = { run, chunks: [] };
      send(this.socket, { kind: 'pull', id }); return;
    }
  }
  receive({ id, data, error }: Transcript) {
    if (!this.current || this.current.run.id !== id) throw new Error('Unexpected transcript chunk.');
    const { run, chunks } = this.current;
    if (data !== undefined) { chunks.push(Buffer.from(data, 'base64')); return; }
    this.current = undefined;
    // A delete or resume may have overtaken the transfer. Never publish an earlier finish as the new one.
    const latest = this.children.history.records.get(id);
    if (latest && latest.started === run.started && latest.ended === run.ended && !isActiveRun(latest)) {
      try {
        if (error) throw new Error(error);
        if (chunks.length) this.children.keepRemoteTranscript(latest, Buffer.concat(chunks));
      } catch (cause) { this.warn(`Could not keep remote transcript ${id}: ${String(cause)}`); }
    }
    this.next();
  }
}
