import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Static } from 'typebox';
import type { HOME_SPAWN, registerSpawn } from './child-session.ts';
import { record } from './core/cache.ts';
import type { PageRequest } from './core/tools.ts';
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryReplica } from './memory-replica.ts';
import { checkWorkspace, readContext } from './remote/workspace.ts';
import { MemoryReader } from './memory.ts';
import { defaults, loadConfig, memoryDirectory, profilePath, readInstructions } from './profiles.ts';
import { allowSearch, IMPORT_GUIDANCE, SEARCH_DOC, VIEW_DOC } from './core/prompts.ts';
import { WINDOW, WINDOW_STEERABLE, windowHandoff } from './prompts.ts';
import { placeView } from './core/messages.ts';
import { connectWindow, isStringList } from './window-client.ts';
import { HANDOFF_TIMEOUT, handoffText } from './handoff.ts';
import { isActiveRun, queuedWindows, queueWindow, readRun, runMessages, unqueueWindow, type FinishReason, type RemoteHandoff, type RemoteWindow } from './runs.ts';
import { COMPLETED_TYPE, HANDOFF_TYPE, MAIN_GUIDANCE, REPORT_TYPE, runTranscript, textContent, WINDOW_TYPE } from './transcript.ts';

/**
 * What this Pi is to its profile, for RPC hosts: `setStatus` with this key carries it as JSON (see `Role`).
 * `window.connected`: whether the window reaches the profile's owner now; `completed`: /complete has handed off.
 */
export const ROLE_STATUS = 'optchat.role';
export type Role = { role: 'owner'; profile: string }
  | { role: 'window'; profile: string; id: string; connected: boolean; completed: boolean; after?: number };
const RECONNECT_MS = 5000;

/** Only memory tools wait for a worker's replica. The first turn can start on the view from Home. */
async function windowMemory(dir: string, worker: boolean) {
  if (worker) {
    const replica = new MemoryReplica(join(dir, 'replica'), { view: '' }, () => {});
    return {
      read: (signal?: AbortSignal) => replica.read(signal),
      settings() {
        const context = readContext(dir);
        if (!context) throw new Error('Connect this worker to Home before opening a window. Its initial context is missing.');
        replica.seed = context;
        return { ...defaults, ...context.settings, instructions: context.instructions };
      },
      view: () => replica.view(),
    };
  }
  const reader = new MemoryReader();
  let memory = await reader.read(memoryDirectory(dir));
  return {
    read: () => memory,
    settings: () => ({ ...loadConfig(dir), instructions: `${readInstructions(dir)}\n\n${IMPORT_GUIDANCE}` }),
    async view() {
      // The owner may be mid-write. Keep the last good snapshot if a refresh fails.
      try { memory = await reader.read(memoryDirectory(dir)); } catch {}
      return memory.render();
    },
  };
}

/** True if the owner or offline queue already recorded this window ID as ending or ended. */
function windowEnded(dir: string, id: string) {
  try {
    const run = readRun(dir, id);
    if (!isActiveRun(run) || !!run.handoff || !!run.window?.completing) return true;
  } catch {}
  return queuedWindows(dir).some(w => w.id === id && (w.reason !== undefined || !!w.completing));
}

/**
 * A connected window whose agent runs here, in its own Pi process: an RPC host's second session on a profile another Pi owns.
 * Pi's own agent loop answers, so the host shows everything and its tools, approvals and MCP stay its own. Memory is read from disk
 * each run and never written; the profile's owner keeps this conversation's record and gets its handoff over the window socket.
 * With no owner to reach, the window queues itself in the profile directory for the next one (see `queueWindow`).
 */
export async function openRemoteWindow(pi: ExtensionAPI, ctx: ExtensionContext, profile: string, { requireOwner = false, workspace, persistent = false }: { requireOwner?: boolean; workspace?: string; persistent?: boolean } = {}) {
  if (workspace) checkWorkspace(workspace);
  const dir = workspace ?? profilePath(profile);
  if (!existsSync(dir)) throw new Error(workspace ? `Worker workspace ${dir} does not exist.` : `Profile ${profile} does not exist.`);
  // A session that goes on after /complete, now or resumed later, is a new conversation: what came before is not this window's.
  // Its branch only: a marker on a branch the user left behind ends nothing here.
  const branch = ctx.sessionManager.getBranch();
  const endedAt = branch.findLastIndex(entry => entry.type === 'custom' && entry.customType === COMPLETED_TYPE);
  const ended = endedAt >= 0 ? branch[endedAt] : undefined;
  let after = ended ? Date.parse(ended.timestamp) : undefined;
  const activeBranch = endedAt >= 0 ? branch.slice(endedAt + 1) : branch;
  let id = randomUUID().slice(0, 8), task: string | undefined, recorded = false;
  if (persistent) {
    const savedIndex = activeBranch.findLastIndex(entry => entry.type === 'custom' && entry.customType === WINDOW_TYPE
      && record(entry.data) && typeof entry.data.id === 'string' && /^[a-zA-Z0-9-]+$/.test(entry.data.id));
    if (savedIndex >= 0) {
      const savedEntry = activeBranch[savedIndex];
      const savedData = savedEntry.type === 'custom' && record(savedEntry.data) ? savedEntry.data : undefined;
      const savedId = typeof savedData?.id === 'string' ? savedData.id : '';
      const handoffStarted = activeBranch.some((entry, i) => entry.type === 'custom_message' && entry.customType === HANDOFF_TYPE
        && (i > savedIndex || record(entry.details) && entry.details.window === savedId));
      if (handoffStarted || windowEnded(dir, savedId)) {
        // Never resurrect a conversation whose /complete or explicit end already ran, even if Pi died before writing COMPLETED_TYPE.
        const lastTs = activeBranch.reduce((max, entry) => {
          const ts = entry.type === 'message' ? entry.message.timestamp : Date.parse(entry.timestamp);
          return Number.isFinite(ts) ? Math.max(max, ts) : max;
        }, 0);
        if (lastTs > 0) {
          const now = Date.now();
          // Bounded step past a same-millisecond entry; never spin on clock-skewed future timestamps.
          if (lastTs >= now && lastTs - now < 50) await new Promise(resolve => setTimeout(resolve, lastTs - now + 2));
          after = Date.now();
        }
      } else {
        id = savedId;
        if (typeof savedData?.after === 'number' && Number.isFinite(savedData.after)) {
          after = after !== undefined ? Math.max(after, savedData.after) : savedData.after;
        }
        const firstUser = activeBranch.slice(savedIndex + 1).find(entry => entry.type === 'message' && entry.message.role === 'user');
        task = typeof savedData?.task === 'string' && savedData.task ? savedData.task
          : firstUser?.type === 'message' && firstUser.message.role === 'user' ? textContent(firstUser.message.content)
          : typeof savedData?.task === 'string' ? savedData.task : undefined;
        recorded = true;
      }
    }
  }
  const memory = await windowMemory(dir, !!workspace);
  let config = memory.settings();
  const owner = workspace ? 'worker' : 'main window';
  type Connection = Awaited<ReturnType<typeof connectWindow>>;
  let connection: Connection | undefined, registered = false, queued = false, completed = false, closed = false, permanentError = false;
  /** What the owner takes from a registered window (see REMOTE_ACTIONS): an older one starts no agents for it. */
  let owns: string[] = [];
  /** Set by /complete: reports and guidance still on their way go into the handoff, not into its handoff turn; the owner sends later reports to the main chat. */
  let late: string[] | undefined;
  /** Messages handed to `pi.sendMessage(..., { deliverAs: 'steer' })` (main-agent guidance and child subagent reports); checked on `/complete` so any that never reached the session stay in the handoff as undelivered/unread. */
  const steered: string[] = [];
  /** Reports flushed immediately on reconnect wait until `openRemoteWindow` has returned and `index.ts` has bound `rpcWindow`. */
  let ready = false;
  const early: string[] = [];
  /** The view goes before the request of the run it was read for, and stays there while it doesn't change, so the rest stays cached. */
  let view: string | undefined, anchor: number | undefined, anchoring = false, handingOff = false;
  const shown = new Map<string, string>();
  const deliver = (text: string) => {
    if (closed) return;
    if (late) late.push(text);
    else {
      steered.push(text);
      pi.sendMessage({ customType: REPORT_TYPE, content: text, display: true, details: { window: id } }, { triggerTurn: true, deliverAs: 'steer' });
    }
  };
  /** Sent only when it changes: the reconnect timer asks every few seconds. */
  const publish = () => {
    if (closed) return; // Pi's context is gone with the session.
    const show = (key: string, text: string) => { if (shown.get(key) !== text) { shown.set(key, text); ctx.ui.setStatus(key, text); } };
    // A restarted owner can't route messages to an existing window until it accepts registration.
    const connected = !!connection && (task === undefined || registered);
    if (ctx.mode === 'rpc') show(ROLE_STATUS, JSON.stringify({ role: 'window', profile, id, connected, completed, ...(after === undefined ? {} : { after }) } satisfies Role));
    show('optchat', `OptChat: ${profile} · ${completed ? 'completed' : `connected window${connected ? '' : ` · ${owner} not reachable`}`}`);
  };
  /** Explicit joins need an owner on open; later they can queue a handoff like any window. */
  const connect = async (required = false) => {
    if (connection) return;
    let opened: Connection | undefined;
    try {
      // Its subagents' reports and messages, which its agent takes as the main agent takes reports.
      opened = await connectWindow(dir, event => {
        if (event.name === 'finished') {
          if (!closed) {
            if (!completed) { completed = true; pi.appendEntry(COMPLETED_TYPE, { window: id }); }
            clearInterval(reconnect); connection?.close(); publish();
          }
          return;
        }
        if (event.name !== 'message' || closed) return;
        if (!ready) { early.push(event.text); return; }
        deliver(event.text);
      }, () => {
        if (!opened || connection !== opened) return;
        connection = undefined; registered = false; publish();
      }, 2000);
      if (closed) { opened.close(); return; }
      connection = opened;
    } catch (error) {
      if (required && workspace) throw new Error(`Cannot reach the worker in ${dir}. Start it before opening a window.`, { cause: error });
      if (required) throw error;
    }
  };
  const self = (): RemoteWindow => {
    const model = ctx.model, session = ctx.sessionManager.getSessionFile();
    return { id, task: task ?? '', cwd: ctx.cwd, model: model ? `${model.provider}/${model.id}` : 'unknown', thinking: pi.getThinkingLevel(), pid: process.pid,
      ...(session ? { session } : {}), ...(after === undefined ? {} : { after }), receives: true, ...(persistent ? { persistent: true } : {}), ...(late ? { completing: true } : {}) };
  };
  /**
   * Connects, and registers with the owner once there is a request; without one reachable, queues itself so a kill can't lose the
   * conversation. One at a time: the reconnect timer and a new run may both ask.
   */
  let syncing: Promise<void> | undefined;
  let notifiedCompleting = false;
  const register = ({ quiet = false } = {}) => syncing ??= (async () => {
    try {
      await connect();
      if (closed || task === undefined || completed || permanentError) return;
      if (connection && !registered) {
        try {
          const withCompleting = !!late;
          owns = (await connection.request('register', JSON.stringify(self())))?.split(' ') ?? [];
          registered = true;
          notifiedCompleting = withCompleting;
          if (queued) { unqueueWindow(dir, id); queued = false; }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/is already ending or ended/.test(message)) {
            if (!completed) { completed = true; pi.appendEntry(COMPLETED_TYPE, { window: id }); }
            permanentError = true; clearInterval(reconnect); connection?.close();
          } else if (/is already a run/.test(message)) {
            permanentError = true; clearInterval(reconnect);
          }
          if (!quiet) ctx.ui.notify(`OptChat could not register this window with the ${owner}: ${message}`, 'warning');
        }
      }
      if (!registered && !queued && !closed && !permanentError) { queueWindow(dir, self()); queued = true; }
    } finally { syncing = undefined; publish(); }
  })();
  // An owner that opens or restarts later gets this window too, so its socket can tell it when the window dies.
  const reconnect = setInterval(() => { if (!connection || task !== undefined && !registered) void register({ quiet: true }); }, RECONNECT_MS);
  reconnect.unref();
  /** Hands the conversation to the owner, or queues it ended. `handoff`: the handoff the window wrote and any unread guidance/reports; without `text` the owner's compactor writes it. */
  const end = async (reason: FinishReason, handoff?: RemoteHandoff) => {
    if (task === undefined) { connection?.close(); return; }
    await register();
    const { text, undelivered, unread } = handoff ?? {};
    if (connection && registered) {
      try {
        // A dropped connection is itself an ending without /complete, which the owner hands off from the transcript.
        if (reason === 'complete') {
          if (owns.includes('handoff-meta')) {
            await connection.request('handoff', text, undefined, { undelivered, unread });
          } else {
            // An older owner ignores frame `undelivered`/`unread` fields, so append them onto the written summary when we have one.
            const body = text ? text
              + (undelivered?.length ? `\nMessages queued but NOT delivered to the agent:\n${undelivered.join('\n')}` : '')
              + (unread?.length ? `\n\nSubagent reports that arrived while this conversation ended:\n\n${unread.join('\n\n')}` : '') : undefined;
            await connection.request('handoff', body);
          }
        }
        connection.close(); return;
      } catch {}
    }
    queueWindow(dir, { ...self(), reason, ...(text ? { text } : {}), ...(undelivered?.length ? { undelivered } : {}), ...(unread?.length ? { unread } : {}) }); queued = true;
    connection?.close();
  };
  const syncTools = (search: boolean) => {
    // tell_main is a window's alone: the main chat has no main to tell.
    const tools = pi.getActiveTools().filter(name => name !== 'search' && name !== 'tell_main');
    pi.setActiveTools([...tools, 'tell_main', ...search ? ['search'] : []]);
  };
  try {
    await connect(requireOwner);
    // A reclaimed persistent conversation registers immediately so queued subagent reports flush without waiting for a prompt.
    if (task !== undefined) await register({ quiet: true });
  } catch (error) { clearInterval(reconnect); throw error; }
  syncTools(config.memorySearch);
  publish();
  setImmediate(() => {
    ready = true;
    if (closed || !early.length) return;
    deliver(early.splice(0).join('\n\n'));
  });

  /** A spawn waits for memory to settle, which can take minutes; timing out would drop this window's connection. */
  const delegate = async (action: 'spawn' | 'spawn-machine' | 'computer' | 'computer-machine' | 'tell' | 'models', text?: string, signal?: AbortSignal) => {
    await register({ quiet: true });
    if (!connection || !registered) throw new Error(workspace ? 'Cannot reach the worker. Retry once it is running.'
      : 'No main window is reachable, so this window can\'t reach subagents now. Try again once the profile is open in Pi or the OptChat app.');
    if (workspace && action === 'computer-machine') throw new Error('Remote windows can only use their own desktop. Omit machine.');
    if (!owns.includes(action)) throw new Error(`The ${owner} runs an older pi-optchat, which does not support ${action} for a connected window. Restart it after updating pi-optchat, then try again.`);
    return await connection.request(action, text, ctx.cwd, { timeout: 30 * 60_000, signal: owns.includes('cancel') ? signal : undefined }) ?? '';
  };

  return {
    id, profile, workspace, session: ctx.sessionManager.getSessionId(),
    get completed() { return completed; },
    memory: memory.read,
    /** Read local chats even without an owner. A machine's transcript needs the owner's link. */
    async page(run: string, page: PageRequest, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!/^[\w-]+$/.test(run)) return undefined;
      try {
        const info = readRun(dir, run);
        if (!info.machine) return runTranscript(runMessages(info), info);
      } catch { return undefined; }
      await register({ quiet: true });
      if (!connection || !registered) throw new Error('No main window is reachable for remote zoom');
      if (!owns.includes('zoom')) throw new Error('Update and restart the main window to zoom remote agents');
      // A short-lived socket lets cancellation abort the owner's lookup without ending this conversation.
      const lookup = await connectWindow(dir, () => {}, () => {});
      signal?.addEventListener('abort', lookup.close, { once: true });
      try {
        signal?.throwIfAborted();
        const text = await lookup.request('zoom', JSON.stringify({ id: run, page }));
        return text === undefined ? undefined : { page: text };
      } finally {
        signal?.removeEventListener('abort', lookup.close);
        lookup.close();
        signal?.throwIfAborted();
      }
    },
    async beforeRun(event: BeforeAgentStartEvent, syncSpawn: ReturnType<typeof registerSpawn>, syncComputer: (local: boolean, machines?: string[]) => string) {
      task ??= event.messageType === 'user' ? event.prompt : textContent(event.message.content);
      if (persistent && !recorded) { pi.appendEntry(WINDOW_TYPE, { id, task, ...(after !== undefined ? { after } : {}) }); recorded = true; }
      if (!handingOff) {
        config = memory.settings();
        const fresh = await memory.view();
        if (fresh !== view || anchor === undefined) { view = fresh; anchoring = true; }
      }
      syncTools(config.memorySearch);
      event.systemPromptOptions.customPrompt = allowSearch(`${WINDOW}\n\n${VIEW_DOC}${config.memorySearch ? SEARCH_DOC : ''}`, config.memorySearch);
      await register();
      let machines: unknown;
      if (registered && connection && owns.includes('machines')) {
        try { machines = JSON.parse(await connection.request('machines') ?? '[]'); } catch { /* No machines if unavailable. */ }
      }
      const hint = syncSpawn(isStringList(machines) ? machines : undefined, config);
      let ready = false, desktops: string[] = [];
      if (!handingOff && registered && connection && owns.includes('computer-ready')) {
        try {
          const targets: unknown = JSON.parse(await connection.request('computer-ready', 'targets') ?? 'false');
          ready = targets === true || record(targets) && targets.local === true; // Older owners return a boolean.
          if (owns.includes('computer-machine') && record(targets) && isStringList(targets.machines)) desktops = targets.machines;
        } catch { /* Owner unavailable. */ }
      }
      event.systemPromptOptions.sections.instructions = [config.instructions, WINDOW_STEERABLE, hint, syncComputer(ready, desktops)].filter(Boolean).join('\n\n');
    },
    /** Pi's messages with the view put in front of the request it was read for. */
    context<M extends AgentMessage>(messages: M[]) {
      // System messages carry the prompt and tool state (the first, then any changes), not the conversation: they all stay.
      let own = after === undefined ? messages : messages.filter(message => message.role === 'system' || message.timestamp >= after);
      if (handingOff) {
        // An aborted turn can leave a steered `optchat-report` message in Pi's steering queue, which `runLoop` drains after
        // our hidden `HANDOFF_TYPE` prompt. Drop anything appended after the handoff request so the model answers the handoff.
        const req = own.findLastIndex(message => message.role === 'custom' && message.customType === HANDOFF_TYPE);
        if (req >= 0) own = own.filter((message, i) => i <= req || message.role !== 'custom' || message.customType !== REPORT_TYPE);
      }
      if (view === undefined) return own;
      if (anchoring) { anchor = undefined; anchoring = false; }
      const placed = placeView(own, view, anchor);
      anchor = placed.anchor;
      return placed.messages;
    },
    /** /tell-main, or the agent's tell_main (`from: 'agent'`): a message to the main agent. */
    async tell(text: string, from?: 'agent') {
      if (!text.trim()) throw new Error('Message is empty');
      if (task === undefined) throw new Error('Send your first request first');
      await register();
      if (!connection || !registered) throw new Error(`No ${owner} is reachable`);
      // Frames run in order on the owner, so this can wait behind a spawn settling memory (see delegate).
      await connection.request('tell-main', text, undefined, { from, timeout: 30 * 60_000 });
    },
    /** Older owners accept bare tasks and may ignore extra fields on an object. Never send a machine spawn as either. */
    spawn(args: Static<typeof HOME_SPAWN>) {
      if (workspace && args.machine !== undefined) throw new Error('Remote windows can only spawn on their own machine. Omit machine.');
      if (args.machine !== undefined) return delegate('spawn-machine', JSON.stringify(args));
      return delegate('spawn', JSON.stringify(args.adopt ? args : args.tasks));
    },
    delegate,
    /** /complete: the window writes its handoff as one more turn of its own (its context still cached), then hands it to the owner. */
    async complete(command: ExtensionCommandContext) {
      if (completed) { command.ui.notify('This conversation is already completed.', 'info'); return; }
      let text: string | undefined;
      late = [];
      // Wait for an in-flight registration before notifying `completing`, so a reply landing now can't leave the owner writable.
      if (syncing) await syncing;
      if (connection && registered && !notifiedCompleting && owns.includes('completing')) {
        notifiedCompleting = true;
        await connection.request('completing').catch(() => {});
      } else if (task !== undefined && !registered) {
        queueWindow(dir, self()); queued = true;
      }
      if (!command.isIdle()) { command.abort(); await command.waitForIdle(); }
      if (closed) return;
      // Any guidance or subagent report steered into Pi's queue that never reached the session (aborted before the next tool
      // boundary) joins whatever arrived on the wire after `/complete` started. Both go through the same undelivered/unread path.
      const missed: string[] = [];
      if (steered.length) {
        const read = new Map<string, number>();
        for (const entry of command.sessionManager.getBranch()) {
          if (entry.type === 'custom_message' && entry.customType === REPORT_TYPE && (after === undefined || Date.parse(entry.timestamp) >= after)) {
            const body = textContent(entry.content);
            read.set(body, (read.get(body) ?? 0) + 1);
          }
        }
        for (const item of steered.splice(0)) {
          const seen = read.get(item) ?? 0;
          if (seen > 0) read.set(item, seen - 1);
          else missed.push(item);
        }
      }
      const snapshot = [...missed, ...late];
      const undelivered = snapshot.filter(item => item.startsWith(MAIN_GUIDANCE));
      const unread = snapshot.filter(item => !item.startsWith(MAIN_GUIDANCE));
      if (task !== undefined) try { text = await writeHandoff(command, undelivered, unread); }
      catch (error) { command.ui.notify(`This window could not write its handoff, so the ${owner}'s compactor writes it: ${error instanceof Error ? error.message : String(error)}`, 'warning'); }
      if (closed) return;
      // Anything else that arrived on the wire while writeHandoff ran is added here so both the window's summary and the owner's fallback carry it.
      const all = [...missed, ...late];
      const finalUndelivered = all.filter(item => item.startsWith(MAIN_GUIDANCE));
      const finalUnread = all.filter(item => !item.startsWith(MAIN_GUIDANCE));
      await end('complete', { text, undelivered: finalUndelivered, unread: finalUnread });
      pi.appendEntry(COMPLETED_TYPE, { window: id });
      completed = true; clearInterval(reconnect); publish();
      command.ui.notify(task === undefined ? 'Nothing to hand off: this conversation had no request.'
        : workspace ? 'Completed. The handoff is saved on this machine for delivery to the main agent.'
        : queued ? 'Completed. No main window is open; the handoff waits in the profile for the next one.' : 'Completed. The main agent has the handoff.', 'info');
    },
    /** Pi is closing this session: non-persistent windows (and any window mid-/complete) hand off from the transcript once the connection drops; persistent idle/active windows suspend. */
    async close() {
      closed = true; clearInterval(reconnect);
      pi.setActiveTools(pi.getActiveTools().filter(name => name !== 'tell_main')); // A host may reuse the session as the owner.
      if (!completed && (!persistent || late)) await end('disconnected');
      else {
        if (!completed && persistent && connection && registered && owns.includes('suspend')) {
          await connection.request('suspend', undefined, undefined, { timeout: 500 }).catch(() => {});
        }
        connection?.close();
      }
    },
  };

  async function writeHandoff(command: ExtensionCommandContext, undelivered: string[], unread: string[]) {
    handingOff = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Hidden from the host's chat: it's OptChat's request, not the user's; the handoff that answers it shows.
      // Pi marks the run started before sendMessage returns, so waitForIdle waits for it.
      pi.sendMessage({ customType: HANDOFF_TYPE, content: windowHandoff('complete', { undelivered, unread, stopped: [] }), display: false, details: { window: id } }, { triggerTurn: true });
      await Promise.race([command.waitForIdle(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { command.abort(); reject(new Error('timed out')); }, HANDOFF_TIMEOUT);
      })]);
    } finally { clearTimeout(timer); handingOff = false; }
    // Its final reply after the request: text next to an earlier tool call never counts.
    const branch = command.sessionManager.getBranch();
    const request = branch.findLastIndex(entry => entry.type === 'custom_message' && entry.customType === HANDOFF_TYPE);
    const reply = request >= 0 ? branch.slice(request).flatMap(entry => entry.type === 'message' ? [entry.message] : []).findLast(message => message.role === 'assistant') : undefined;
    if (reply?.role !== 'assistant') throw new Error('it did not answer');
    return handoffText(reply);
  }
}
