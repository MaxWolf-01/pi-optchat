import { createConnection, type Socket } from 'node:net';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { record } from './core/cache.ts';
import { checkPatch, loadConfig, lockProfile, patchConfigFile, ProfileBusyError, profileSocket, type ConfigPatch, type ProfileConfig } from './profiles.ts';

// The connected-window protocol and its client, without Pi: Pi's windows use it, and so can another app through pi-optchat/files.
// The server is serveWindows in window-bridge.ts, in the Pi that owns the profile.

/** `register` and `handoff` are a window whose agent runs in its own process (an RPC host's): it registers once it has a request,
 * and `handoff` ends it with the handoff it wrote. A window that drops its connection without one ended without /complete.
 * Its `spawn`, `computer`, `tell` and `models` are its agent's tools, run here; its subagents' reports come back as `message` events. */
const ACTIONS = ['list-agents', 'attach', 'start', 'say', 'tell-main', 'answer', 'interrupt', 'stop', 'resume', 'withdraw', 'complete', 'register', 'handoff', 'configure', 'resume-cut-off', 'spawn', 'spawn-machine', 'machines', 'computer', 'computer-machine', 'computer-ready', 'zoom', 'tell', 'models', 'completing', 'suspend', 'end-window',
  'generate-title', 'import-start', 'import-start-model', 'import-start-entries', 'import-pause', 'import-resume', 'import-resume-model', 'import-discard'] as const;
export type Action = typeof ACTIONS[number];
const isAction = (value: unknown): value is Action => ACTIONS.some(action => action === value);
/** An app's import requests: pi-optchat/files' startImport (with its selection) and controlImport. */
export type ImportAction = Extract<Action, `import-${string}`>;
export const isImportAction = (action: Action): action is ImportAction => action.startsWith('import-');
/** `from: 'agent'`: a window's agent sent this `tell-main` (its tell_main tool), not the user.
 * `undelivered`/`unread`: on `handoff`, messages queued for a completing remote window that its agent never read. */
interface Request {
  kind: 'request'; id: number; action: Action; text?: string; cwd?: string; activeOnly?: boolean; from?: 'agent';
  undelivered?: string[]; unread?: string[];
}
interface Reply { kind: 'reply'; id: number; error?: string; text?: string }
/** A tool the subagent is running right now, with its streamed output so far. */
export interface LiveTool { id: string; name: string; args: unknown; output?: unknown; started: number }
/** What the subagent is doing between finished messages: its streaming reply, running tools, and your messages it has not read yet. */
export interface LiveState { state: string; model: string; streaming?: AssistantMessage; tools: LiveTool[]; agents?: number; queued?: string[] }
/**
 * `from` marks the conversation itself (your messages and the agent's replies); other messages have no `from`.
 * `message` carries the agent's own messages (replies with tool calls, tool results) so the window can draw them with Pi's components.
 */
export interface WindowEvent {
  kind: 'event'; name: 'started' | 'message' | 'status' | 'finished'; text: string; from?: 'user' | 'agent';
  message?: WindowMessage; live?: LiveState;
  /** On `started` in an attached window: the subagent's spawn title, if it has one. */
  title?: string;
}
/** What the window draws with Pi's components: the agent's replies and its tool results. */
export type WindowMessage = AssistantMessage | ToolResultMessage;
type Frame = Request | Reply | WindowEvent | { kind: 'cancel'; id: number };
const isMessage = (value: unknown): value is WindowMessage => record(value) && (value.role === 'assistant' || value.role === 'toolResult') && Array.isArray(value.content);
export const isAssistant = (value: unknown): value is AssistantMessage => isMessage(value) && value.role === 'assistant';
const isLive = (value: unknown): value is LiveState => record(value) && typeof value.state === 'string' && typeof value.model === 'string'
  && (value.streaming === undefined || isAssistant(value.streaming))
  && Array.isArray(value.tools) && value.tools.every(t => record(t) && typeof t.id === 'string' && typeof t.name === 'string' && typeof t.started === 'number')
  && (value.agents === undefined || typeof value.agents === 'number')
  && (value.queued === undefined || Array.isArray(value.queued) && value.queued.every(text => typeof text === 'string'));
export const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
function parse(value: unknown): Frame {
  if (!record(value)) throw new Error('Invalid window message');
  const name = value.name, action = value.action, from = value.from;
  if (value.kind === 'event' && (name === 'started' || name === 'message' || name === 'status' || name === 'finished') && typeof value.text === 'string')
    return { kind: 'event', name, text: value.text, from: from === 'user' || from === 'agent' ? from : undefined,
      message: isMessage(value.message) ? value.message : undefined, live: isLive(value.live) ? value.live : undefined,
      title: typeof value.title === 'string' ? value.title : undefined };
  if (typeof value.id !== 'number' || !Number.isSafeInteger(value.id)) throw new Error('Invalid request ID');
  if (value.kind === 'cancel') return { kind: 'cancel', id: value.id };
  if (value.kind === 'reply' && (value.error === undefined || typeof value.error === 'string') && (value.text === undefined || typeof value.text === 'string'))
    return { kind: 'reply', id: value.id, error: value.error, text: value.text };
  if (value.kind === 'request' && isAction(action)
    && (value.text === undefined || typeof value.text === 'string') && (value.cwd === undefined || typeof value.cwd === 'string')
    && (value.activeOnly === undefined || typeof value.activeOnly === 'boolean')
    && (value.undelivered === undefined || isStringList(value.undelivered))
    && (value.unread === undefined || isStringList(value.unread)))
    return { kind: 'request', id: value.id, action, text: value.text, cwd: value.cwd, activeOnly: value.activeOnly as boolean | undefined, from: value.from === 'agent' ? 'agent' : undefined,
      ...(value.undelivered ? { undelivered: value.undelivered } : {}), ...(value.unread ? { unread: value.unread } : {}) };
  throw new Error('Invalid window message');
}

const MAX_FRAME = 4_000_000;
/** Local JSONL protocol, bounded before parsing. On POSIX the socket file is mode 0600, so only its OS user can connect; a Windows named pipe has no file permissions, so its hashed profile name is the only separation. */
export function wire(socket: Socket, receive: (frame: Frame) => void) {
  let chunks: Buffer[] = [], size = 0;
  socket.on('error', () => {});
  socket.on('data', (raw: Buffer | string) => {
    const chunk = typeof raw === 'string' ? Buffer.from(raw) : raw;
    let start = 0;
    for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
      if (socket.destroyed) return;
      const part = chunk.subarray(start, end);
      if (size + part.length > MAX_FRAME) { chunks = []; size = 0; socket.destroy(); return; }
      const line = chunks.length ? Buffer.concat([...chunks, part], size + part.length).toString('utf8') : part.toString('utf8');
      chunks = []; size = 0;
      try { receive(parse(JSON.parse(line))); } catch { socket.destroy(); return; }
    }
    if (start < chunk.length && !socket.destroyed) {
      const tail = start ? chunk.subarray(start) : chunk;
      size += tail.length;
      if (size > MAX_FRAME) { chunks = []; size = 0; socket.destroy(); return; }
      chunks.push(tail);
    }
  });
  return (frame: Frame) => {
    if (socket.destroyed) return;
    if (socket.writableLength > MAX_FRAME) { socket.destroy(); return; }
    socket.write(JSON.stringify(frame) + '\n');
  };
}

export async function connectWindow(directory: string, event: (event: WindowEvent) => void, disconnected: () => void, connectTimeout = 5000) {
  const socket = createConnection(profileSocket(directory, 'windows'));
  let next = 0;
  const pending = new Map<number, { resolve: (text?: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const send = wire(socket, frame => {
    if (frame.kind === 'event') { event(frame); return; }
    if (frame.kind !== 'reply') { socket.destroy(); return; }
    const request = pending.get(frame.id); if (!request) return;
    clearTimeout(request.timer); pending.delete(frame.id);
    if (frame.error) request.reject(new Error(frame.error)); else request.resolve(frame.text);
  });
  socket.on('close', () => {
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('Connection to the original Pi window was lost')); }
    pending.clear(); disconnected();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve); socket.once('error', reject);
    socket.setTimeout(connectTimeout, () => socket.destroy(new Error('Profile owner did not respond')));
  }).catch((error: unknown) => {
    const code = record(error) ? error.code : undefined;
    throw code === 'ENOENT' || code === 'ECONNREFUSED'
      ? new Error('No running OptChat session on this profile accepts connections. A headless run (pi -p) holding it does not accept connections; once it exits, open the profile instead.', { cause: error }) : error;
  });
  socket.setTimeout(0);
  return {
    async request(action: Action, text?: string, cwd?: string, options: { signal?: AbortSignal; timeout?: number; activeOnly?: boolean; limit?: number; from?: 'agent'; undelivered?: string[]; unread?: string[] } = {}) {
      if (socket.destroyed) throw new Error('The original Pi window is disconnected');
      const limit = options.limit ?? 256_000;
      if (text && text.length > limit) throw new Error(`Connected-window messages are limited to ${limit.toLocaleString('en')} characters`);
      const id = next++, { signal } = options;
      signal?.throwIfAborted();
      const cancel = () => {
        const request = pending.get(id);
        if (!request || !signal) return;
        pending.delete(id); clearTimeout(request.timer);
        send({ kind: 'cancel', id });
        request.reject(signal.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      return await new Promise<string | undefined>((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Owner response timed out; closing this connection')); socket.destroy(); }, options.timeout ?? 120_000);
        pending.set(id, { resolve, reject, timer });
        send({ kind: 'request', id, action, text, cwd, activeOnly: options.activeOnly, from: options.from,
          ...(options.undelivered?.length ? { undelivered: options.undelivered } : {}),
          ...(options.unread?.length ? { unread: options.unread } : {}) });
      }).finally(() => signal?.removeEventListener('abort', cancel));
    },
    close() { socket.destroy(); },
  };
}

export interface AttachableAgent { id: string; task: string; title?: string; state: string }
/** Query the owner, not run metadata on disk: it knows which main/terminal views are actually open. */
export async function listAttachableAgents(directory: string, timeout = 2000): Promise<AttachableAgent[]> {
  const deadline = Date.now() + timeout;
  const connection = await connectWindow(directory, () => {}, () => {}, timeout);
  try {
    const agents: unknown = JSON.parse(await connection.request('list-agents', undefined, undefined, { timeout: Math.max(1, deadline - Date.now()) }) ?? '[]');
    if (!Array.isArray(agents) || !agents.every(agent => record(agent) && typeof agent.id === 'string'
      && typeof agent.task === 'string' && (agent.title === undefined || typeof agent.title === 'string') && (agent.state === 'running' || agent.state === 'waiting' || agent.state === 'paused')))
      throw new Error('Invalid background agent list from the profile owner');
    return agents;
  } finally { connection.close(); }
}

/**
 * One of a profile's subagents, opened by its exact ID (see `readRuns`) in the Pi that owns the profile: its conversation so far,
 * then live, arrives through `event`. `say` sends it a message as the user, `resume` does once it has finished, `interrupt` cuts
 * its current turn (it goes on with messages it has not read yet, or waits for the next one), `stop` ends it, and its report goes
 * to its parent as from the Agents page. Closing detaches only: the agent keeps running. Throws if no Pi has the profile open or
 * it has no such agent.
 */
export async function attachAgent(profileDirectory: string, id: string, event: (event: WindowEvent) => void, disconnected: () => void = () => {}) {
  const connection = await connectWindow(profileDirectory, event, disconnected);
  try { await connection.request('attach', id); }
  catch (error) { connection.close(); throw error; }
  return {
    async say(text: string) { await connection.request('say', text); },
    /** What the interrupt did, as the owner words it. */
    interrupt: () => connection.request('interrupt'),
    async stop() { await connection.request('stop'); },
    /**
     * A finished agent goes on with `text` from the user, in its earlier conversation; its new report goes to its parent. As with
     * the main agent's tell, only the main agent's own subagents resume: a nested one throws "Only <parent> can resume it…", and a
     * live one refuses (use `say`).
     */
    async resume(text: string) { await connection.request('resume', text); },
    close: () => connection.close(),
  };
}
export type AttachedAgent = Awaited<ReturnType<typeof attachAgent>>;

export interface WindowTitleOptions { mode: 'initial' | 'regenerate'; previousTitle?: string }
/** Ask the profile owner to name a connected conversation from its saved transcript. Returns the saved title, or
 * undefined if there is no usable evidence or title. A failed request leaves the existing title alone. */
export async function generateWindowTitle(profileDirectory: string, id: string, options: WindowTitleOptions) {
  const connection = await connectWindow(profileDirectory, () => {}, () => {});
  try { return await connection.request('generate-title', JSON.stringify({ ...options, id })); }
  finally { connection.close(); }
}

/** Explicitly ends a connected RPC window (whether currently live or suspended), running its interrupted handoff and
 * transferring any surviving children and held reports to Main. Idempotent for already-ended or never-registered IDs. */
export async function endWindow(profileDirectory: string, id: string) {
  const connection = await connectWindow(profileDirectory, () => {}, () => {});
  try { await connection.request('end-window', id); }
  finally { connection.close(); }
}

/**
 * Resumes the subagents the profile's last Pi close or crash cut off, in the Pi that owns it now, and tells its main agent once,
 * as interactive Pi does by itself when it opens a profile. An RPC host (the OptChat app) resumes nothing by itself: it asks the
 * user, then calls this. Nothing cut off is nothing to do. Throws if no Pi has the profile open.
 */
export async function resumeCutOff(profileDirectory: string) {
  const connection = await connectWindow(profileDirectory, () => {}, () => {});
  try { await connection.request('resume-cut-off'); }
  finally { connection.close(); }
}
/**
 * Changes a profile's settings or its compactor or subagent model, as /optchat settings does, and returns the config as it now is.
 * While a Pi owns the profile, that Pi applies the change at once (a model must be one it is logged in to); otherwise config.json
 * changes under the profile's lock, keeping keys this copy doesn't know. Throws the reason a change can't be made.
 */
export async function updateConfig(profileDirectory: string, patch: ConfigPatch): Promise<ProfileConfig> {
  checkPatch(patch);
  // Only the lock holder writes the profile: taking the lock is also how this finds out no Pi owns it.
  const unlock = await lockProfile(profileDirectory, 'pi-optchat/files, changing config.json').catch((error: unknown) => {
    if (error instanceof ProfileBusyError) return undefined;
    throw error;
  });
  if (unlock) {
    try { return patchConfigFile(profileDirectory, patch); }
    finally { await unlock(); }
  }
  const connection = await connectWindow(profileDirectory, () => {}, () => {}).catch((error: unknown) => {
    throw new Error('The profile is busy: its Pi is still starting, runs headless (pi -p, which takes no changes), or another change is being saved. Try again shortly.', { cause: error });
  });
  try { await connection.request('configure', JSON.stringify(patch)); }
  finally { connection.close(); }
  return loadConfig(profileDirectory);
}
