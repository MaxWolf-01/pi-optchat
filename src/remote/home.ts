import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWrite } from '../store.ts';
import type { Children } from '../agents.ts';
import { isActiveRun, isRun } from '../run-record.ts';
import { TranscriptPulls } from './transcripts.ts';
import { listen, receive, send, type Announcement, type Operation, type Reply, type Request, type ToHome } from './protocol.ts';

type Pending = { machine: string; request: Request; route: (socket?: Socket) => void; finish: (reply: Reply) => void };

/** Local app announcements outlive individual links. A reconnect reissues unanswered requests with the same opId. */
export class RemoteHome {
  private readonly catalogs = new Map<Socket, string[]>();
  private readonly links = new Map<string, { socket: Socket; pulls: TranscriptPulls; announcedIdle?: boolean }>();
  private readonly pending = new Map<string, Pending>();
  private closing = false;
  private readonly ready = new Set<Socket>();
  /** Remains true across an intentional idle disconnect. Unknown after Home restarts: reconnect to drain reports. */
  private readonly idle = new Set<string>();
  // Main already has PendingReports receipts. For windows, remember the one event per machine
  // that might be replayed: no second event is sent until the worker has persisted our ACK.
  private delivered: Map<string, string>;
  constructor(private readonly receipts: string, private readonly children: Children, private readonly available: () => boolean, private readonly retryMs = 3000) {
    this.delivered = new Map(existsSync(receipts) ? JSON.parse(readFileSync(receipts, 'utf8')) : []);
  }
  get machines() { return [...new Set([...this.catalogs.values()].flat().concat([...this.links.keys()]))]; }
  private needsLink(machine: string) {
    return !this.idle.has(machine) || this.links.get(machine)?.pulls.busy || [...this.pending.values()].some(p => p.machine === machine)
      || this.children.ids.some(id => this.children.history.records.get(id)?.machine === machine);
  }
  private update(machine: string, catalog?: Socket) {
    if (this.closing) return;
    const link = this.links.get(machine), needed = this.needsLink(machine);
    if (link && !this.ready.has(link.socket)) return;
    if (!link && !needed) return;
    // The first busy/idle event for each link tells the app the worker has received its context.
    if (!catalog && link?.announcedIdle === !needed) return;
    const kind = !link ? 'connect' : needed ? 'busy' : 'idle';
    if (link) link.announcedIdle = !needed;
    for (const [client, names] of this.catalogs) if ((!catalog || client === catalog) && names.includes(machine)) send(client, { kind, machine });
  }
  private route(machine: string, socket?: Socket) {
    for (const p of this.pending.values()) if (p.machine === machine) p.route(socket);
    this.update(machine);
  }
  accept(socket: Socket, warn: (text: string) => void) {
    let machine: string | undefined;
    socket.on('close', () => {
      this.catalogs.delete(socket); this.ready.delete(socket);
      if (machine && this.links.get(machine)?.socket === socket) {
        if (this.links.get(machine)?.pulls.busy) this.idle.delete(machine);
        this.links.delete(machine);
        this.route(machine);
      }
    });
    receive<ToHome | Announcement>(socket, async frame => {
      if (frame.kind === 'machines' && !machine) {
        this.catalogs.set(socket, frame.machines);
        for (const name of frame.machines) this.update(name, socket);
        return;
      }
      if (frame.kind === 'link' && !machine && frame.machine) {
        machine = frame.machine;
        this.links.get(machine)?.socket.destroy();
        this.links.set(machine, { socket, pulls: new TranscriptPulls(socket, this.children, warn) });
        this.idle.delete(machine);
        try { send(socket, { kind: 'hello', version: 1, context: await this.children.remoteContext() }); }
        catch (error) { throw new Error(`Cannot seed ${machine}: ${String(error)}`); } // receive closes the link and warns Home.
        return;
      }
      if (!machine) throw new Error('No machine attached.');
      // During import, keep the pipe and backpressure the worker. Never ACK a report we haven't recorded.
      if (!this.available()) {
        socket.pause();
        try { while (!this.available() && !this.closing && !socket.destroyed) await delay(100); }
        finally { if (!socket.destroyed) socket.resume(); }
      }
      const link = this.links.get(machine);
      if (this.closing || link?.socket !== socket || socket.destroyed) return;
      const { pulls } = link;
      if (frame.kind === 'idle' || frame.kind === 'ready') {
        if (frame.idle) this.idle.add(machine); else this.idle.delete(machine);
      }
      switch (frame.kind) {
        case 'ready': {
          const known = new Set(frame.ids);
          for (const run of this.children.history.records.values()) if (run.machine === machine && isActiveRun(run) && !known.has(run.id)) this.children.forget(machine, run.id);
          this.ready.add(socket);
          pulls.next();
          this.route(machine, socket);
          break;
        }
        case 'idle': this.update(machine); break;
        case 'run': {
          if (!isRun(frame.run)) throw new Error('Invalid remote projection.');
          const run = this.children.project(machine, frame.run);
          if (frame.run.sessionFile) pulls.observe(run);
          if (this.ready.has(socket)) { pulls.next(); this.update(machine); }
          break;
        }
        case 'transcript': pulls.receive(frame); if (!pulls.busy) this.update(machine); break;
        case 'deleted':
          pulls.drop(frame.id);
          this.children.forget(machine, frame.id);
          this.update(machine); break;
        case 'event':
          if (this.delivered.get(machine) !== frame.event.id) {
            await this.children.remoteReport(frame.event);
            if (frame.event.parent) {
              const next = new Map(this.delivered).set(machine, frame.event.id);
              atomicWrite(this.receipts, JSON.stringify([...next]));
              this.delivered = next;
            }
          }
          send(socket, { kind: 'ack', seq: frame.event.seq }); break;
        case 'reply': {
          const p = this.pending.get(frame.opId);
          if (p?.machine === machine) p.finish(frame);
          break;
        }
        default: throw new Error('Unexpected worker frame.');
      }
    }, warn);
  }
  /** Idempotent: every stale snapshot prompts another release until the worker saves the change. */
  release(machine: string, id: string, window: string) {
    const socket = this.links.get(machine)?.socket;
    if (socket) send(socket, { kind: 'release', id, window });
  }
  async call(machine: string, operation: Operation, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closing || !this.available()) throw new Error('Profile is importing or closing.');
    if (operation.action === 'spawn' && !this.machines.includes(machine)) throw new Error(`Unknown machine: ${machine}. Available: ${this.machines.join(', ') || 'none'}.`);
    const opId = randomUUID(), request: Request = { kind: 'request', opId, operation };
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const cancel = () => reject(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    let timeout: NodeJS.Timeout | undefined, waitingForLink = false;
    const route = (socket?: Socket) => {
      if (!socket && waitingForLink) return; // A failed handshake doesn't buy another offline budget.
      waitingForLink = !socket;
      clearTimeout(timeout);
      const wait = socket ? 30 * 60_000 : operation.action === 'tell' ? this.retryMs : 30_000;
      timeout = setTimeout(() => reject(new Error(`${machine} ${socket ? 'did not reply' : 'is offline or unreachable'}. ${operation.action} was not confirmed. Check its agents before retrying.`)), wait);
      if (socket) send(socket, request);
    };
    this.pending.set(opId, { machine, request, route, finish: reply => 'error' in reply ? reject(new Error(reply.error)) : resolve(reply.text) });
    const retry = setInterval(() => { if (!this.links.has(machine)) this.update(machine); }, 500);
    try {
      const socket = this.links.get(machine)?.socket;
      route(socket && this.ready.has(socket) ? socket : undefined);
      this.update(machine);
      return await promise;
    } finally {
      clearTimeout(timeout); clearInterval(retry); signal?.removeEventListener('abort', cancel);
      this.pending.delete(opId); this.update(machine);
    }
  }
  get busy() { return [...this.pending.values()].some(p => p.request.operation.action !== 'zoom'); }
  close() {
    this.closing = true;
    for (const { request: { opId }, finish } of this.pending.values()) finish({ kind: 'reply', opId, error: 'Home is closing.' });
  }
}

export async function serveHome(dir: string, children: Children, available: () => boolean, warn: (text: string) => void, retryMs?: number) {
  const home = new RemoteHome(join(dir, 'remote-window-receipts.json'), children, available, retryMs);
  const close = await listen(dir, socket => home.accept(socket, warn));
  children.remote = home;
  return async () => { children.remote = undefined; home.close(); await close(); };
}
