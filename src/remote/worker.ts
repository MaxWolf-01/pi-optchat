import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { probeComputer } from '../computer.ts';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { isActiveRun, type RunInfo } from '../run-record.ts';
import { Children, taskDirectory } from '../agents.ts';
import { UsageLedger } from '../usage.ts';
import { createWindowTitler } from '../window-title.ts';
import { createHandoffSummarizer } from '../handoff.ts';
import { serveWindows } from '../window-bridge.ts';
import { checkWorkspace } from './workspace.ts';
import { MemoryReplica } from '../memory-replica.ts';
import { defaults } from '../profiles.ts';
import { atomicWrite } from '../store.ts';
import { streamTranscript } from './transcripts.ts';
import { reportReceipt } from '../pending-reports.ts';
import { Outbox } from './outbox.ts';
import { REMOTE_PROTOCOL, contextHash, drain, listen, receive, runDigest, send, usesDesktop, type Context, type DesktopPolicy, type Operation, type Reply, type Result, type Request, type ToHome, type ToWorker } from './protocol.ts';

// Home retries within minutes. Keep a full day of receipts, including uncertain operations across worker restarts.
const DAY = 86_400_000;
function pruneReceipts(dir: string, warn: (message: string) => void) {
  const folder = join(dir, 'operations'), cutoff = Date.now() - DAY;
  try {
    if (existsSync(folder)) for (const name of readdirSync(folder)) {
      const file = join(folder, name);
      const stat = name.endsWith('.json') && statSync(file, { throwIfNoEntry: false });
      if (stat && stat.mtimeMs < cutoff) rmSync(file, { force: true });
    }
  } catch (error) { warn(`Could not prune worker receipts: ${String(error)}`); }
}

/** Home needs pending guidance, not the history already in the transcript. A single oversized task,
 * report or handoff must not prevent the snapshot reaching ready (and the outbox replay after it). */
function projection(run: RunInfo): RunInfo {
  const projected = { ...run, pendingReport: undefined, queuedReports: undefined, cutOffNotified: undefined, guidance: run.guidance.filter(g => g.state !== 'delivered') };
  // Running paths are reservations; old terminal records may also name files Pi never wrote.
  if (projected.sessionFile && (isActiveRun(run) || !existsSync(projected.sessionFile))) delete projected.sessionFile;
  if (Buffer.byteLength(JSON.stringify(projected)) < 3_900_000) return projected;
  const notice = `Too large to preview. See the transcript with zoom("${run.id}").`;
  return { ...projected, task: `${run.task.slice(0, 500)}… ${notice}`, guidance: [], report: run.report && notice,
    handoff: run.handoff && { reason: run.handoff.reason, delivered: run.handoff.delivered, text: notice } };
}

/** Mutations are serialized across connections. Save the intent before running: after a process crash an
 * incomplete receipt means uncertain, never permission to launch a second copy or repeat a steer. */
async function execute(dir: string, { opId, operation }: Request, perform: (op: Operation) => Promise<string | Result>): Promise<Reply> {
  if (!/^[a-zA-Z0-9-]+$/.test(opId)) throw new Error('Invalid operation ID.');
  const file = join(dir, 'operations', opId + '.json');
  if (operation.action !== 'zoom') {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
    atomicWrite(file, JSON.stringify({ kind: 'reply', opId, error: 'Worker restarted before confirming this operation. Check its agents before retrying.' }));
  }
  let reply: Reply;
  try {
    const result = await perform(operation);
    reply = { kind: 'reply', opId, ...(typeof result === 'string' ? { text: result } : result) };
  } catch (error) { reply = { kind: 'reply', opId, error: error instanceof Error ? error.message : String(error) }; }
  if (operation.action !== 'zoom') atomicWrite(file, JSON.stringify(reply));
  return reply;
}

export const OFFLINE = 'The main agent may be offline. Continue independently where possible. Your updates and final report will be delivered on reconnect; do not wait for a prompt reply.';

type WorkerOptions = { probeComputer?: typeof probeComputer; builtins?: () => Iterable<string>; noticeMs?: number; shutdown?: () => void; idleMs?: number };

/** A worker owns only its workspace. Its Pi RPC process and children outlive any number of app connections. */
export async function serveWorker(dir: string, cwd: string, registry: ModelRegistry, warn: (text: string) => void,
  options: WorkerOptions = {}) {
  checkWorkspace(dir);
  // Exclusive bind before recovery: a second startup must not mark the first worker’s runs cut off.
  let worker: ReturnType<typeof openWorker> | undefined;
  const close = await listen(dir, socket => worker ? worker.accept(socket) : socket.destroy());
  try {
    const service = openWorker(dir, cwd, registry, warn, options);
    worker = service;
    const windows = await serveWindows(dir, service.children, service.available, service.report, { worker: service, generateTitle: service.generateTitle });
    return { children: service.children, close: () => close(() => service.close(windows)) };
  } catch (error) { await close(worker?.close); throw error; }
}

function openWorker(dir: string, cwd: string, registry: ModelRegistry, warn: (text: string) => void,
  { builtins, probeComputer, noticeMs = 180_000, shutdown, idleMs = 600_000 }: WorkerOptions) {
  pruneReceipts(dir, warn);
  let link: Socket | undefined, timer: NodeJS.Timeout | undefined, closing = false;
  const publish = (frame: ToHome) => { if (link) send(link, frame); };
  // Changes to runs still flow during a snapshot. Wait to replay the journal until Home sees ready.
  let syncing = false;
  const outbox = new Outbox(dir, event => { if (!syncing) publish({ kind: 'event', event }); });
  const contextFile = join(dir, 'context.json');
  let lastContextJson = existsSync(contextFile) ? readFileSync(contextFile, 'utf8') : undefined;
  let context: Context | undefined = lastContextJson ? JSON.parse(lastContextJson) : undefined;
  let currentContextHash = context ? contextHash(context) : '';
  const memory = new MemoryReplica(join(dir, 'replica'), context ?? { view: '' }, (kind, text) => outbox.record({ text, quiet: true, user: kind === 'user' }));
  function seed(next: Context) {
    const serialized = JSON.stringify(next);
    if (serialized !== lastContextJson) {
      atomicWrite(contextFile, serialized);
      lastContextJson = serialized;
    }
    context = next; currentContextHash = contextHash(next); memory.seed = next;
  }
  const compactor = () => context?.settings.compactor ?? defaults.compactor;
  const usage = new UsageLedger(dir);
  const account = (message: AssistantMessage) => usage.compression(message, 'compactor', context?.session ?? '');
  const parent = (id: string) => children.history.records.get(id)?.homeWindow;
  let desktop: { policy: DesktopPolicy; controller: AbortController } | undefined;
  const children: Children = new Children(memory, registry, () => context?.choice ?? defaults.subagent, () => context?.instructions ?? '',
    async (text, { count, quiet, once } = {}) => outbox.record({ text, count, quiet, id: once ? reportReceipt({ text }) : undefined }), warn, dir, {
      summarizeHandoff: createHandoffSummarizer(registry, compactor, account, undefined, dir),
      get parentSession() { return context?.session; },
      builtins, probeComputer,
      get allowComputer() { return !!desktop; },
      get desktopSignal() { return desktop?.controller.signal; },
      // computerLocal is Home's preference. This machine is authorized by the live grant instead.
      settings: () => ({ ...(context?.settings ?? defaults), computerUse: !!desktop, computerLocal: true,
        computer: desktop?.policy.computer, computerPermissionMode: desktop?.policy.computerPermissionMode }),
      hold: (key, texts, id, member) => outbox.hold(key, texts.length && member ? { id, parent: parent(member), text: texts.join('\n\n'), count: texts.length } : undefined),
      rootReport: (id, report, batch) => outbox.record({ ...report, parent: parent(id) }, batch),
    });
  // Never inherit desktop access from context.json. A new Home, even on the same workspace,
  // needs its own grant. Abort in-flight MCP startup as well as running and paused sessions.
  function setDesktop(policy?: DesktopPolicy) {
    if (policy) {
      if (desktop) desktop.policy = policy;
      else {
        desktop = { policy, controller: new AbortController() };
        children.refreshComputer();
      }
    } else if (desktop) {
      desktop.controller.abort(); desktop = undefined;
      for (const id of children.ids) if (children.live(id)?.info.computer) void children.stop(id, 'desktop').catch(error => warn(String(error)));
    }
  }
  children.recoverWorkerReports();
  children.history.onSave = run => { if (link) send(link, { kind: 'run', run: projection(run) }); };
  children.history.onRemove = id => publish({ kind: 'deleted', id });
  // Unlike link idleness, process idleness ignores durable events: a fresh worker replays them on reconnect.
  // Sockets and pending commands (including startup recovery) can own work before a child is running.
  let holds = 0, exit: NodeJS.Timeout | undefined;
  function checkExit() {
    if (!shutdown || closing) return;
    if (holds || children.active) {
      if (exit) { clearTimeout(exit); exit = undefined; }
      return;
    }
    exit ??= setTimeout(() => {
      exit = undefined;
      if (holds || children.active || closing) return;
      closing = true;
      shutdown();
    }, idleMs).unref();
  }
  function keepAlive() {
    holds++; checkExit();
    return () => { holds--; checkExit(); };
  }
  // A cancelled launch can finish without ever saving a run. Home still needs the idle edge
  // after the command to know there's no outstanding work on this link.
  let commands = 0;
  const idle = () => !commands && !children.active && outbox.empty;
  const windows = () => children.openWindows.map(run => run.id);
  let lastIdle = idle(), lastWindows: string[] = [];
  function activity() {
    checkExit();
    const current = idle(), open = windows();
    if (current === lastIdle && open.length === lastWindows.length && open.every((id, i) => id === lastWindows[i])) return;
    lastIdle = current; lastWindows = open;
    publish({ kind: 'idle', idle: current, windows: open });
  }
  children.subscribe(activity);
  outbox.onChange = activity;
  function disconnected() {
    if (closing || link || !children.active || timer) return;
    timer = setTimeout(() => {
      for (const run of children.working) if (!run.parentId && run.state !== 'stopping') void children.tell(run.id, OFFLINE).catch(error => warn(String(error)));
    }, noticeMs).unref();
  }
  async function perform(op: Operation, directory: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if ('context' in op && op.context) seed(op.context);
    switch (op.action) {
      case 'computer': {
        if (!context) throw new Error('Missing worker context.');
        if (!/^[a-f0-9]{8}$/.test(op.id) || children.history.records.has(op.id)) throw new Error('Invalid or duplicate remote run ID.');
        return children.computer(op.task, directory, signal, undefined, { context, ids: [op.id], parent: op.parent });
      }
      case 'spawn': {
        const effective = op.context ?? context;
        if (!effective) throw new Error('Missing worker context.');
        if (!op.ids.length || op.ids.length !== op.tasks.length || new Set(op.ids).size !== op.ids.length ||
          op.ids.some(id => !/^[a-f0-9]{8}$/.test(id) || children.history.records.has(id))) throw new Error('Invalid or duplicate remote run ID.');
        return children.start(op.tasks, directory, undefined, undefined, op.adopt, { ...op, context: effective });
      }
      case 'adopt': {
        if (!('homeWindow' in op)) return children.handover(op.window, op.message, op.ids);
        const result = children.commitWindowAdoption(op.ids, { homeWindow: op.homeWindow });
        // The notice already has a preview budget. Rollback answers share the remainder of the frame.
        if (result.held.length && Buffer.byteLength(JSON.stringify(result)) > 3_900_000) {
          const limit = Math.floor(100_000 / result.held.length);
          for (const report of result.held) if (report.text.length > limit) {
            report.text = `${report.text.slice(0, limit).toWellFormed()}… See zoom("${report.id}").`;
          }
        }
        return result;
      }
      case 'tell': return children.tell(op.id, op.message, op.source, undefined, signal);
      case 'interrupt': return children.interrupt(op.id, 'started');
      case 'resume': return children.resumeByUser(op.id, op.message, signal);
      // A synchronous refusal wins; don't serialize unrelated work behind a tool ignoring its abort.
      case 'stop': {
        const stopping = children.stop(op.id);
        await Promise.race([stopping, undefined]);
        void stopping.catch(error => warn(`Could not finish stopping ${op.id}: ${String(error)}`));
        return 'Stopping.';
      }
      case 'delete': if (children.history.records.has(op.id)) await children.remove(op.id); return 'Deleted.';
      case 'zoom': {
        const transcript = await children.page(op.id, op.page);
        if (!transcript) throw new Error(`No run ${op.id}.`);
        return transcript.page;
      }
      default: throw new Error('Unknown worker operation.');
    }
  }
  // Ownership transfers synchronously. The compactor may take minutes; don't queue commands behind it.
  void children.recoverHandoffs().catch(error => warn(`Could not recover worker handoffs: ${String(error)}`));
  let queue = children.resumeCutOff().then(disconnected)
    .catch(error => warn(`Could not resume remote agents: ${String(error)}`)).finally(keepAlive());
  function accept(socket: Socket) {
    let directory = cwd;
    const cancellable = new Map<string, AbortController>();
    receive<ToWorker>(socket, async frame => {
      if (closing) { socket.destroy(); return; }
      if (frame.kind === 'hello') {
        if (frame.version !== REMOTE_PROTOCOL) throw new Error(`Unsupported worker protocol version ${frame.version}.`);
        if (frame.context) seed(frame.context);
        directory = frame.cwd === undefined ? cwd : taskDirectory(homedir(), frame.cwd);
        // Liveness probes and failed handshakes are not a Home connection.
        socket.once('close', keepAlive());
        socket.once('close', () => { if (socket === link) { link = undefined; setDesktop(); disconnected(); } });
        setDesktop(); link?.destroy(); link = socket; clearTimeout(timer); timer = undefined;
        syncing = true;
        try {
          // Queue run IDs in priority order (active/transferable first), then look up and project fresh
          // right before each send so live saves/deletes during backpressure are never overwritten or resurrected.
          const activeIds: string[] = [], finishedIds: string[] = [];
          for (const run of children.history.records.values()) {
            if (isActiveRun(run) || run.cutOff || run.pausedOnClose) activeIds.push(run.id);
            else finishedIds.push(run.id);
          }
          for (const id of [...activeIds, ...finishedIds]) {
            const current = children.history.records.get(id);
            if (!current) continue;
            const projected = projection(current);
            if (!isActiveRun(current) && !current.cutOff && !current.pausedOnClose) {
              const known = frame.known?.[id];
              if (known) {
                const [digest, hasSession] = known.split(':');
                if (digest === runDigest(projected) && (!projected.sessionFile || hasSession === '1')) continue;
              }
            }
            if (send(socket, { kind: 'run', run: projected }) === false) await drain(socket);
            if (link !== socket || !socket.writable) return;
          }
        } finally { if (link === socket) syncing = false; }
        lastIdle = idle(); lastWindows = windows();
        publish({ kind: 'ready', windows: lastWindows, computer: true, ids: [...children.history.records.keys()], idle: lastIdle, contextHash: currentContextHash });
        outbox.replay(); return;
      }
      if (link !== socket) throw new Error('Worker handshake required.');
      if (frame.kind === 'desktop') { setDesktop(frame.policy); return; }
      if (frame.kind === 'cancel-computer') { cancellable.get(frame.opId)?.abort(); return; }
      if (frame.kind === 'ack') { outbox.ack(frame.seq); return; }
      if (frame.kind === 'pull') { void streamTranscript(socket, frame.id, () => children.history.records.get(frame.id)); return; }
      if (frame.kind === 'release') {
        const run = children.history.records.get(frame.id);
        if (run && run.homeWindow === frame.window) {
          if (!frame.rollback) run.inheritedFrom = run.homeWindow;
          delete run.homeWindow;
          children.history.save(run);
        }
        return;
      }
      if (frame.kind !== 'request') throw new Error('Unknown worker request.');
      const request = usesDesktop(frame.operation, children.history.records) ? new AbortController() : undefined;
      if (request) cancellable.set(frame.opId, request);
      const signal = request && AbortSignal.any([request.signal, desktop?.controller.signal ?? AbortSignal.abort()]);
      const run = async () => {
        const reply = await execute(dir, frame, operation => perform(operation, directory, signal));
        cancellable.delete(frame.opId);
        send(socket, { ...reply, contextHash: currentContextHash }); disconnected();
      };
      const fail = (error: unknown) => { warn(String(error)); socket.destroy(); };
      if (frame.operation.action === 'zoom') void run().catch(fail);
      else {
        const release = keepAlive();
        commands++; activity();
        queue = queue.then(run).catch(fail).finally(() => { commands--; release(); activity(); });
      }
    }, warn);
  }
  const prune = setInterval(() => pruneReceipts(dir, warn), DAY).unref();
  return {
    children, accept, keepAlive, available: () => !closing, report: async (text: string) => outbox.record({ text }),
    generateTitle: createWindowTitler(children, registry, compactor, account, dir),
    async close(windows?: () => Promise<void>) {
      closing = true; clearInterval(prune); clearTimeout(timer); clearTimeout(exit); children.deferHandoffs();
      await windows?.(); await queue; await children.close();
    },
  };
}
