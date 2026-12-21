import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import type { Task } from '../agents.ts';
import type { PageRequest } from '../core/tools.ts';
import type { Report } from '../pending-reports.ts';
import type { ChildReport } from '../report-batch.ts';
import { bindSocket, profileSocket, type ModelChoice, type ProfileConfig } from '../profiles.ts';
import type { RunInfo } from '../run-record.ts';
import type { Settings } from '../settings.ts';

import { REMOTE_PROTOCOL, type Announcement, type CatalogEvent } from './catalog.ts';
export { REMOTE_PROTOCOL, type Announcement, type CatalogEvent };

export type DesktopPolicy = Pick<ProfileConfig, 'computer' | 'computerPermissionMode'>;
export type Context = { view: string; generation?: string; instructions: string; choice: ModelChoice; settings: Settings & DesktopPolicy & { compactor?: ModelChoice }; session: string };
export type Root = { ids: string[]; parent?: string; context?: Context };
export type ResolvedRoot = { ids: string[]; parent?: string; context: Context };
export type Operation =
  | { action: 'computer'; task: Task; id: string; parent?: string; context?: Context }
  | ({ action: 'spawn'; tasks: Task[]; adopt?: string[] } & Root)
  | ({ action: 'adopt'; ids: string[]; context?: Context } & ({ homeWindow: string } | { window: string; message: string }))
  | { action: 'tell'; id: string; message: string; source: 'manager' | 'user'; context?: Context }
  | { action: 'resume'; id: string; message: string; context?: Context }
  | { action: 'stop' | 'delete' | 'interrupt'; id: string }
  | { action: 'zoom'; id: string; page: PageRequest };
/** Only work that can start or continue a desktop needs a live, non-replayable request. */
export const usesDesktop = (op: Operation, records: ReadonlyMap<string, RunInfo>) => op.action === 'computer'
  || (op.action === 'tell' || op.action === 'resume') && records.get(op.id)?.computer === true;
export type Request = { kind: 'request'; opId: string; operation: Operation };
/** An adoption notice may contain results the worker detached before Main could notify its window. */
export type Result = { text: string; held?: ChildReport[] };
export type Reply = { kind: 'reply'; opId: string; contextHash?: string } & (Result | { error: string });
export type Event = Report & { seq: number; id: string; parent?: string; user?: boolean };
export type Transcript = { kind: 'transcript'; id: string; data?: string; error?: string };
export type ToWorker = Request | { kind: 'pull'; id: string }
  | { kind: 'desktop'; policy?: DesktopPolicy } | { kind: 'cancel-computer'; opId: string }
  | { kind: 'hello'; version: typeof REMOTE_PROTOCOL; cwd?: string; context?: Context; known?: Record<string, string> }
  | { kind: 'ack'; seq: number } | { kind: 'release'; id: string; window: string; rollback?: boolean };
export type ToHome = Reply | Transcript | { kind: 'event'; event: Event } | { kind: 'run'; run: RunInfo }
  | { kind: 'deleted'; id: string } | { kind: 'ready'; computer?: boolean; ids: string[]; idle: boolean; contextHash?: string; windows?: string[] }
  | { kind: 'idle'; idle: boolean; windows?: string[] };

export function contextHash(context: Context): string {
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}
/** Canonical digest of a run's projected fields so Home and Worker agree when a finished run is already synced. */
export function runDigest(run: RunInfo): string {
  const guidance = run.guidance.filter(g => g.state !== 'delivered');
  return createHash('sha256').update(JSON.stringify([
    run.id, run.task, run.cwd, run.model, run.thinking, run.title ?? null,
    run.parentSession, run.started, run.ended ?? null, run.parentId ?? run.homeWindow ?? null,
    run.depth, run.state, run.report ?? null, run.inheritedFrom ?? null,
    run.connected ?? false, run.handoff ?? null, run.pausedOnClose ?? false, guidance, ...(run.computer ? [true] : []),
  ])).digest('hex').slice(0, 16);
}

export const MAX_FRAME = 4_000_000;
export function send(socket: Socket, frame: ToHome | ToWorker | Announcement | CatalogEvent) {
  if (!socket.writable) return;
  if (socket.writableLength > MAX_FRAME) { socket.destroy(); return; }
  return socket.write(JSON.stringify(frame) + '\n');
}
/** A snapshot can exceed the socket queue many times. A dropped bridge must also release the writer. */
export function drain(socket: Socket) {
  return new Promise<void>(resolve => {
    const done = () => {
      socket.off('drain', done).off('close', done).off('error', done);
      resolve();
    };
    socket.once('drain', done).once('close', done).once('error', done);
  });
}
/** Ordered JSON lines between matching OptChat installations. A broken pipe loses no worker state. */
export function receive<T>(socket: Socket, handle: (frame: T) => void | Promise<void>, warn: (text: string) => void) {
  let chunks: Buffer[] = [], size = 0, queue = Promise.resolve();
  socket.on('data', (raw: Buffer | string) => {
    const chunk = typeof raw === 'string' ? Buffer.from(raw) : raw;
    let start = 0;
    for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
      if (socket.destroyed) return;
      const part = chunk.subarray(start, end);
      if (size + part.length > MAX_FRAME) { chunks = []; size = 0; socket.destroy(); return; }
      const line = chunks.length ? Buffer.concat([...chunks, part], size + part.length).toString('utf8') : part.toString('utf8');
      chunks = []; size = 0;
      queue = queue.then(() => { if (!socket.destroyed) return handle(JSON.parse(line)); })
        .catch(error => { socket.destroy(); warn(`Remote agent link: ${String(error)}`); });
    }
    if (start < chunk.length && !socket.destroyed) {
      const tail = start ? chunk.subarray(start) : chunk;
      size += tail.length;
      if (size > MAX_FRAME) { chunks = []; size = 0; socket.destroy(); return; }
      chunks.push(tail);
    }
  });
}

/** The app runs a single worker per workspace; Home already holds its profile lock. */
export async function listen(directory: string, accept: (socket: Socket) => void) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let closing = false;
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    if (closing) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket));
    accept(socket);
  });
  const close = await bindSocket(server, profileSocket(directory, 'remote'), 'liveness');
  return async (drain?: () => Promise<void>) => {
    closing = true;
    for (const socket of sockets) socket.destroy();
    // Keep the socket exclusively bound until the workspace is safe to reopen.
    try { await drain?.(); } finally { await close(); }
  };
}
