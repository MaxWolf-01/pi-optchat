import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWrite } from '../store.ts';
import type { Children } from '../agents.ts';
import { isActiveRun, isRun } from '../run-record.ts';
import { TranscriptPulls } from './transcripts.ts';
import { MAX_FRAME, REMOTE_PROTOCOL, contextHash, listen, receive, runDigest, send, usesDesktop, type Announcement, type Operation, type Reply, type Result, type Request, type ToHome } from './protocol.ts';

type Pending = { machine: string; request: Request; route: (socket?: Socket) => void; finish: (reply: Reply) => void };
type Link = {
  socket: Socket;
  pulls: TranscriptPulls;
  announcedIdle?: boolean;
  windows?: string[];
  computer?: boolean;
  grant?: string;
  tracksContext?: boolean;
  ackedContextHash?: string;
  /** Context-carrying ops currently in flight on this link (opId -> true if full context was sent). */
  inFlightContext: Map<string, boolean>;
};

const MAX_HELLO_BYTES = MAX_FRAME - 65_536;
const tracksContact = (operation: Operation) => operation.action === 'spawn' || operation.action === 'computer' || operation.action === 'adopt' || operation.action === 'tell' || operation.action === 'resume';
function omitContext(operation: Operation): Operation {
  if (!('context' in operation) || !operation.context) return operation;
  const { context: _, ...rest } = operation;
  return rest;
}

/** Local app announcements outlive individual links. A reconnect reissues unanswered requests with the same opId. */
export class RemoteHome {
  private readonly catalogs = new Map<Socket, Extract<Announcement, { kind: 'machines' }>>();
  private readonly links = new Map<string, Link>();
  private readonly pending = new Map<string, Pending>();
  private closing = false;
  private readonly ready = new Set<Socket>();
  // A catalog entry alone means available, not used. Revisit known workers once after restart to drain overnight reports.
  private readonly draining = new Set<string>();
  // Persisted before a work-starting op crosses the wire, cleared once the worker confirms idle with nothing pending.
  private contacts: Set<string>;
  // Main already has PendingReports receipts. For windows, remember the one event per machine
  // that might be replayed: no second event is sent until the worker has persisted our ACK.
  private delivered: Map<string, string>;
  constructor(
    private readonly receipts: string,
    private readonly children: Children,
    private readonly available: () => boolean,
    private readonly retryMs = 3000,
    private readonly contactsFile = join(dirname(receipts), 'remote-contacts.json'),
  ) {
    this.delivered = new Map(existsSync(receipts) ? JSON.parse(readFileSync(receipts, 'utf8')) : []);
    this.contacts = new Set<string>(existsSync(contactsFile) ? JSON.parse(readFileSync(contactsFile, 'utf8')) : []);
    for (const run of children.history.records.values()) if (run.machine) this.draining.add(run.machine);
    for (const machine of this.delivered.keys()) this.draining.add(machine);
    for (const machine of this.contacts) this.draining.add(machine);
  }
  private contact(machine: string, needed: boolean) {
    if (this.contacts.has(machine) === needed) return;
    const next = new Set(this.contacts);
    if (needed) next.add(machine); else next.delete(machine);
    atomicWrite(this.contactsFile, JSON.stringify([...next]));
    this.contacts = next;
  }
  get machines() { return [...new Set([...this.catalogs.values()].flatMap(c => c.machines).concat([...this.links.keys()]))]; }
  /** A live worker reports its open windows separately from its durable run history. */
  get openWindows() {
    const windows = [];
    for (const [machine, link] of this.links) if (this.ready.has(link.socket)) {
      for (const id of link.windows ?? []) {
        const run = this.children.history.records.get(id);
        if (run?.machine === machine && run.connected) windows.push(run);
      }
    }
    return windows;
  }
  get computers() {
    return [...new Set([...this.catalogs.values()].flatMap(({ machines, computers }) =>
      machines.filter(name => computers?.includes(name) && this.links.get(name)?.computer !== false)))];
  }
  /** A live grant is separate from persisted Context: even a worker with a warm replica needs Home. */
  refreshComputers() {
    const computers = this.children.computerMachines;
    // A withdrawn target may never finish connecting. Recheck queued launches now.
    for (const pending of this.pending.values()) {
      if (!computers.includes(pending.machine) && usesDesktop(pending.request.operation, this.children.history.records)) pending.route();
    }
    for (const [machine, link] of this.links) if (link.computer) {
      const policy = computers.includes(machine) ? this.children.computerPolicy : undefined;
      const grant = JSON.stringify(policy);
      if (link.grant === grant) continue;
      link.grant = grant;
      send(link.socket, { kind: 'desktop', policy });
    }
  }
  private needsLink(machine: string) {
    return this.draining.has(machine) || this.links.get(machine)?.pulls.busy || [...this.pending.values()].some(p => p.machine === machine)
      || this.children.ids.some(id => this.children.history.records.get(id)?.machine === machine);
  }
  private update(machine: string, { catalog, useMemory }: { catalog?: Socket; useMemory?: boolean } = {}) {
    if (this.closing) return;
    const link = this.links.get(machine), needed = this.needsLink(machine);
    if (link && !this.ready.has(link.socket)) return;
    if (link && !needed) this.contact(machine, false);
    if (!link && !needed) return;
    // The first busy/idle event for each link tells the app the worker has received its context.
    if (!useMemory && !catalog && link?.announcedIdle === !needed) return;
    const kind = !link ? 'connect' : needed ? 'busy' : 'idle';
    if (link) link.announcedIdle = !needed;
    for (const [client, { machines: names }] of this.catalogs) if ((!catalog || client === catalog) && names.includes(machine)) send(client, { kind, machine, useMemory });
  }
  private route(machine: string, socket?: Socket) {
    for (const p of this.pending.values()) if (p.machine === machine) p.route(socket);
    this.update(machine);
  }
  accept(socket: Socket, warn: (text: string) => void) {
    let machine: string | undefined;
    socket.on('close', () => {
      if (this.catalogs.delete(socket)) this.refreshComputers();
      this.ready.delete(socket);
      if (machine && this.links.get(machine)?.socket === socket) {
        if (this.links.get(machine)?.pulls.busy) this.draining.add(machine);
        this.links.delete(machine);
        this.route(machine);
      }
    });
    receive<ToHome | Announcement>(socket, async frame => {
      if (frame.kind === 'machines' && !machine) {
        this.catalogs.set(socket, frame);
        this.refreshComputers();
        for (const name of frame.machines) this.update(name, { catalog: socket });
        return;
      }
      if (frame.kind === 'link' && !machine && frame.machine) {
        machine = frame.machine;
        this.links.get(machine)?.socket.destroy();
        const link: Link = { socket, pulls: new TranscriptPulls(socket, this.children, warn), inFlightContext: new Map() };
        this.links.set(machine, link);
        try {
          const context = await this.children.remoteContext();
          if (this.links.get(machine) !== link || socket.destroyed) return;
          const hello: Extract<import('./protocol.ts').ToWorker, { kind: 'hello' }> = { kind: 'hello', version: REMOTE_PROTOCOL, cwd: frame.cwd, context };
          // Bound optional `known` catalog by UTF-8 byte length so an oversized hello falls back to a full snapshot.
          const budget = MAX_HELLO_BYTES - Buffer.byteLength(JSON.stringify(hello), 'utf8') - 12;
          if (budget > 0) {
            const known: Record<string, string> = {};
            let used = 0, fits = true;
            for (const run of this.children.history.records.values()) {
              if (run.machine !== machine || isActiveRun(run) || run.cutOff || run.pausedOnClose || run.pendingRelease) continue;
              const value = `${runDigest(run)}:${run.sessionFile && existsSync(run.sessionFile) ? 1 : 0}`;
              const entryBytes = Buffer.byteLength(JSON.stringify(run.id), 'utf8') + Buffer.byteLength(JSON.stringify(value), 'utf8') + 2;
              if (used + entryBytes > budget) { fits = false; break; }
              known[run.id] = value;
              used += entryBytes;
            }
            if (fits && used > 0) hello.known = known;
          }
          send(socket, hello);
        }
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
        link.windows = frame.windows;
        if (frame.idle) this.draining.delete(machine); else this.draining.add(machine);
      }
      switch (frame.kind) {
        case 'ready': {
          const known = new Set(frame.ids);
          for (const run of this.children.history.records.values()) if (run.machine === machine && isActiveRun(run) && !known.has(run.id)) this.children.forget(machine, run.id);
          link.tracksContext = typeof frame.contextHash === 'string';
          link.ackedContextHash = link.tracksContext && frame.contextHash ? frame.contextHash : undefined;
          link.computer = frame.computer === true;
          if (link.computer) this.refreshComputers();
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
          else pulls.drop(run.id);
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
  /** A window closing between the adoption request and its reply never took ownership. */
  adopting(id: string, window: string) {
    for (const { request: { operation } } of this.pending.values()) {
      if (operation.action === 'adopt' && 'homeWindow' in operation && operation.homeWindow === window && operation.ids.includes(id)) return true;
    }
    return false;
  }
  /** Idempotent: every stale snapshot prompts another release until the worker saves the change. */
  release(machine: string, id: string, window: string, rollback = false) {
    const socket = this.links.get(machine)?.socket;
    if (socket) send(socket, { kind: 'release', id, window, rollback });
  }
  async call(machine: string, operation: Operation, signal?: AbortSignal) {
    return (await this.request(machine, operation, signal)).text;
  }
  async request(machine: string, operation: Operation, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closing || !this.available()) throw new Error('Profile is importing or closing.');
    if (operation.action === 'spawn' && !this.machines.includes(machine)) throw new Error(`Unknown machine: ${machine}. Available: ${this.machines.sort().join(', ') || 'none'}.`);
    const desktop = usesDesktop(operation, this.children.history.records);
    const opId = randomUUID(), request: Request = { kind: 'request', opId, operation };
    const { promise, resolve, reject } = Promise.withResolvers<Result>();
    const cancel = () => reject(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    const contact = tracksContact(operation);
    const opContextHash = 'context' in operation && operation.context ? contextHash(operation.context) : undefined;
    let timeout: NodeJS.Timeout | undefined, waitingForLink = false, sent = false, replied = false, sentOn: Socket | undefined;
    const route = (socket?: Socket) => {
      if (desktop) {
        if (this.links.get(machine)?.computer === false) return reject(new Error(`${machine} runs an older worker. Update pi-optchat and restart the worker for computer use.`));
        if (!this.children.computerMachines.includes(machine)) return reject(new Error(`Computer use is not ready on ${machine}.`));
        if (sent) return reject(new Error(`Desktop connection to ${machine} was lost. Check its agents before retrying.`));
      }
      if (!socket && waitingForLink) return; // A failed handshake doesn't buy another offline budget.
      waitingForLink = !socket;
      clearTimeout(timeout);
      const wait = socket ? 30 * 60_000 : operation.action === 'tell' || operation.action === 'interrupt' ? this.retryMs : 30_000;
      timeout = setTimeout(() => reject(new Error(`${machine} ${socket ? 'did not reply' : 'is offline or unreachable'}. ${operation.action} was not confirmed. Check its agents before retrying.`)), wait);
      if (socket) {
        if (contact) {
          this.contact(machine, true);
          // Background catch-up is also busy. Only a new work request may recreate a deleted replica.
          if (!sent) this.update(machine, { useMemory: true });
        }
        sent = true;
        sentOn = socket;
        const link = this.links.get(machine);
        let wire: Request = request;
        if (opContextHash && link?.socket === socket) {
          const hasMutating = [...link.inFlightContext.values()].some(Boolean);
          const canOmit = link.tracksContext === true && !hasMutating && link.ackedContextHash === opContextHash;
          if (!canOmit) link.ackedContextHash = undefined;
          link.inFlightContext.set(opId, !canOmit);
          if (canOmit) wire = { kind: 'request', opId, operation: omitContext(operation) };
        }
        send(socket, wire);
      }
    };
    this.pending.set(opId, {
      machine, request, route,
      finish: reply => {
        replied = true;
        if (opContextHash && sentOn) {
          const link = this.links.get(machine);
          if (link?.socket === sentOn) {
            link.inFlightContext.delete(opId);
            if (link.tracksContext && link.inFlightContext.size === 0) {
              link.ackedContextHash = typeof reply.contextHash === 'string' && reply.contextHash ? reply.contextHash : undefined;
            } else if (typeof reply.contextHash !== 'string') {
              link.ackedContextHash = undefined;
            }
          }
        }
        if ('error' in reply) reject(new Error(reply.error));
        else resolve(reply);
      },
    });
    const retry = setInterval(() => { if (!this.links.has(machine)) this.update(machine); }, 500);
    try {
      const socket = this.links.get(machine)?.socket;
      route(socket && this.ready.has(socket) ? socket : undefined);
      this.update(machine);
      return await promise;
    } finally {
      clearTimeout(timeout); clearInterval(retry); signal?.removeEventListener('abort', cancel);
      if (desktop && !replied && sentOn) send(sentOn, { kind: 'cancel-computer', opId });
      if (!replied && opContextHash && sentOn) {
        const link = this.links.get(machine);
        if (link?.socket === sentOn) {
          const mutating = link.inFlightContext.get(opId);
          link.inFlightContext.delete(opId);
          if (mutating) link.ackedContextHash = undefined;
        }
      }
      if (contact && sent && !replied && !this.closing) this.draining.add(machine);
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
