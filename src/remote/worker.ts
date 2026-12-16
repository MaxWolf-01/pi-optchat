import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { RunInfo } from '../run-record.ts';
import { Children, taskDirectory } from '../agents.ts';
import { runPage } from '../core/tools.ts';
import { UsageLedger } from '../usage.ts';
import { createWindowTitler } from '../window-title.ts';
import { createHandoffSummarizer } from '../handoff.ts';
import { serveWindows } from '../window-bridge.ts';
import { checkWorkspace, readContext } from './workspace.ts';
import { MemoryReplica } from '../memory-replica.ts';
import { defaults } from '../profiles.ts';
import { atomicWrite } from '../store.ts';
import { runTranscript } from '../transcript.ts';
import { streamTranscript } from './transcripts.ts';
import { reportReceipt } from '../pending-reports.ts';
import { Outbox } from './outbox.ts';
import { REMOTE_PROTOCOL, drain, listen, receive, send, type Context, type Operation, type Reply, type Request, type ToHome, type ToWorker } from './protocol.ts';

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
  const projected = { ...run, pendingReport: undefined, guidance: run.guidance.filter(g => g.state !== 'delivered') };
  if (Buffer.byteLength(JSON.stringify(projected)) < 3_900_000) return projected;
  const notice = `Too large to preview. See the transcript with zoom("${run.id}").`;
  return { ...projected, task: `${run.task.slice(0, 500)}… ${notice}`, guidance: [], report: run.report && notice,
    handoff: run.handoff && { reason: run.handoff.reason, delivered: run.handoff.delivered, text: notice } };
}

/** Mutations are serialized across connections. Save the intent before running: after a process crash an
 * incomplete receipt means uncertain, never permission to launch a second copy or repeat a steer. */
async function execute(dir: string, { opId, operation }: Request, perform: (op: Operation) => Promise<string>): Promise<Reply> {
  if (!/^[a-zA-Z0-9-]+$/.test(opId)) throw new Error('Invalid operation ID.');
  const file = join(dir, 'operations', opId + '.json');
  if (operation.action !== 'zoom') {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
    atomicWrite(file, JSON.stringify({ kind: 'reply', opId, error: 'Worker restarted before confirming this operation. Check its agents before retrying.' }));
  }
  let reply: Reply;
  try { reply = { kind: 'reply', opId, text: await perform(operation) }; }
  catch (error) { reply = { kind: 'reply', opId, error: error instanceof Error ? error.message : String(error) }; }
  if (operation.action !== 'zoom') atomicWrite(file, JSON.stringify(reply));
  return reply;
}

export const OFFLINE = 'The main agent may be offline. Continue independently where possible. Your updates and final report will be delivered on reconnect; do not wait for a prompt reply.';

type WorkerOptions = { builtins?: () => Iterable<string>; noticeMs?: number; shutdown?: () => void; idleMs?: number };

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
  { builtins, noticeMs = 180_000, shutdown, idleMs = 120_000 }: WorkerOptions) {
  pruneReceipts(dir, warn);
  let link: Socket | undefined, timer: NodeJS.Timeout | undefined, closing = false;
  const publish = (frame: ToHome) => { if (link) send(link, frame); };
  // Changes to runs still flow during a snapshot. Wait to replay the journal until Home sees ready.
  let syncing = false;
  const outbox = new Outbox(dir, event => { if (!syncing) publish({ kind: 'event', event }); });
  let context = readContext(dir);
  const memory = new MemoryReplica(join(dir, 'replica'), context ?? { view: '' }, (kind, text) => outbox.record({ text, quiet: true, user: kind === 'user' }));
  function seed(next: Context) {
    atomicWrite(join(dir, 'context.json'), JSON.stringify(next));
    context = next; memory.seed = next;
  }
  const compactor = () => context?.settings.compactor ?? defaults.compactor;
  const usage = new UsageLedger(dir);
  const account = (message: AssistantMessage) => usage.compression(message, 'compactor', context?.session ?? '');
  const parent = (id: string) => children.history.records.get(id)?.homeWindow;
  const children: Children = new Children(memory, registry, () => context?.choice ?? defaults.subagent, () => context?.instructions ?? '',
    async (text, { count, quiet, once } = {}) => outbox.record({ text, count, quiet, id: once ? reportReceipt({ text }) : undefined }), warn, dir, {
      summarizeHandoff: createHandoffSummarizer(registry, compactor, account, undefined, dir),
      get parentSession() { return context?.session; },
      builtins, settings: () => context?.settings ?? defaults,
      hold: (key, texts, id) => outbox.hold(key, texts.length ? { id, parent: parent(key), text: texts.join('\n\n'), count: texts.length } : undefined),
      rootReport: (id, report, batch) => outbox.record({ ...report, parent: parent(id) }, batch),
    });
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
  const idle = () => !children.active && outbox.empty;
  let lastIdle = idle();
  function activity() {
    checkExit();
    const current = idle();
    if (current !== lastIdle) { lastIdle = current; publish({ kind: 'idle', idle: current }); }
  }
  children.subscribe(activity);
  outbox.onChange = activity;
  function disconnected() {
    if (closing || link || !children.active || timer) return;
    timer = setTimeout(() => {
      for (const run of children.working) if (!run.connected && !run.parentId && run.state !== 'stopping') void children.tell(run.id, OFFLINE).catch(error => warn(String(error)));
    }, noticeMs).unref();
  }
  async function perform(op: Operation, directory: string) {
    if ('context' in op) seed(op.context);
    switch (op.action) {
      case 'spawn': {
        if (!op.ids.length || op.ids.length !== op.tasks.length || new Set(op.ids).size !== op.ids.length ||
          op.ids.some(id => !/^[a-f0-9]{8}$/.test(id) || children.history.records.has(id))) throw new Error('Invalid or duplicate remote run ID.');
        for (const id of op.adopt ?? []) {
          let run = children.history.records.get(id);
          while (run?.parentId) run = children.history.records.get(run.parentId);
          if (run?.homeWindow !== op.parent) throw new Error('You can only adopt your own descendants.');
        }
        return children.start(op.tasks, directory, undefined, undefined, op.adopt, op);
      }
      case 'tell': return children.tell(op.id, op.message, op.source);
      case 'interrupt': return children.interrupt(op.id, 'started');
      case 'resume': return children.resumeByUser(op.id, op.message);
      // A synchronous refusal wins; don't serialize unrelated work behind a tool ignoring its abort.
      case 'stop': {
        const stopping = children.stop(op.id);
        await Promise.race([stopping, undefined]);
        void stopping.catch(error => warn(`Could not finish stopping ${op.id}: ${String(error)}`));
        return 'Stopping.';
      }
      case 'delete': if (children.history.records.has(op.id)) await children.remove(op.id); return 'Deleted.';
      case 'zoom': {
        const messages = children.transcript(op.id);
        if (!messages) throw new Error(`No run ${op.id}.`);
        return runPage(runTranscript(messages), op.page.offset, op.page.limit);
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
    receive<ToWorker>(socket, async frame => {
      if (closing) { socket.destroy(); return; }
      if (frame.kind === 'hello') {
        if (frame.version !== REMOTE_PROTOCOL) throw new Error(`Unsupported worker protocol version ${frame.version}.`);
        if (frame.context) seed(frame.context);
        directory = frame.cwd === undefined ? cwd : taskDirectory(homedir(), frame.cwd);
        // Liveness probes and failed handshakes are not a Home connection.
        socket.once('close', keepAlive());
        socket.once('close', () => { if (socket === link) { link = undefined; disconnected(); } });
        link?.destroy(); link = socket; clearTimeout(timer); timer = undefined;
        syncing = true;
        try {
          for (const run of children.history.records.values()) {
            if (send(socket, { kind: 'run', run: projection(run) }) === false) await drain(socket);
            if (link !== socket || !socket.writable) return;
          }
        } finally { if (link === socket) syncing = false; }
        lastIdle = idle();
        publish({ kind: 'ready', ids: [...children.history.records.keys()], idle: lastIdle });
        outbox.replay(); return;
      }
      if (link !== socket) throw new Error('Worker handshake required.');
      if (frame.kind === 'ack') { outbox.ack(frame.seq); return; }
      if (frame.kind === 'pull') { void streamTranscript(socket, frame.id, () => children.history.records.get(frame.id)); return; }
      if (frame.kind === 'release') {
        const run = children.history.records.get(frame.id);
        if (run && run.homeWindow === frame.window) {
          run.inheritedFrom = run.homeWindow;
          delete run.homeWindow;
          children.history.save(run);
        }
        return;
      }
      if (frame.kind !== 'request') throw new Error('Unknown worker request.');
      const run = async () => {
        const reply = await execute(dir, frame, op => perform(op, directory));
        send(socket, reply); activity(); disconnected();
      };
      const fail = (error: unknown) => { warn(String(error)); socket.destroy(); };
      if (frame.operation.action === 'zoom') void run().catch(fail);
      else queue = queue.then(run).catch(fail).finally(keepAlive());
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
