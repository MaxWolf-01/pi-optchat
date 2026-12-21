import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { record } from './core/cache.ts';

// A profile's run records (`runs/<id>.optchat.json`) and how to read them, without Pi, so pi-optchat/files can list them too.

/** `paused`: interrupted by the user with nothing queued, alive and waiting for its next message. `interrupted` is a finished run cut off by Pi closing or a connected window ending. */
export const runStates = ['running', 'waiting', 'stopping', 'completed', 'failed', 'stopped', 'interrupted', 'paused'] as const;
export type RunState = typeof runStates[number];
const finishReasons = ['complete', 'disconnected', 'owner-stopped', 'failed'] as const;
export type FinishReason = typeof finishReasons[number];
export const isFinishReason = (value: unknown): value is FinishReason => finishReasons.some(reason => reason === value);
export interface RunInfo {
  id: string; task: string; cwd: string; model: string; thinking: string;
  /** The spawning agent's short label for the task, or a generated title for a connected conversation. */
  title?: string;
  parentSession: string; sessionFile?: string; started: number; ended?: number;
  parentId?: string; depth: number;
  state: RunState; report?: string;
  /** Worker root: stable outbox ID between saving the result and journaling its report. */
  pendingReport?: string;
  /** RPC window that handed this subtree to Main. Provenance, not a live parent. */
  inheritedFrom?: string;
  /** Home projection only: window awaiting worker release, even if the handover never reached it. */
  pendingRelease?: string;
  /** Handed to a window by Main: survive even a terminal window ending. */
  returnToMain?: boolean;
  /** The machine owning this projected subagent; never a session to resume here. */
  machine?: string;
  /** Worker root whose parent lives on Home, not in the worker's Children. */
  homeWindow?: string;
  /** A session with desktop access, also when resumed. */
  computer?: boolean;
  connected?: boolean;
  /** A connected window whose agent runs in its own Pi process (an RPC host's second session on a busy profile): `pid` is that
   * process, `session` its live Pi session file, copied when the window ends. The record is all this process has of it. `after`: a window
   * that went on after /complete shares that session with the conversations before it, so only its messages from then on are its.
   * `persistent`: disconnects suspend the window instead of ending it until `/complete` or an explicit `endWindow`.
   * `completing`: `/complete` has already started, so a disconnect or restart ends it instead of suspending. */
  window?: { pid: number; session?: string; after?: number; persistent?: boolean; completing?: boolean };
  /** Reports held while a persistent RPC window is suspended, flushed when it reconnects or folded into `handoff.unread` if ended. */
  queuedReports?: QueuedWindowReport[];
  /** `unread`: reports its subagents sent while it was paused, which it never read; its handoff includes them. */
  handoff?: { reason: FinishReason; text?: string; delivered?: boolean; unread?: string[] };
  /** Working when Pi closed or crashed: the next start resumes it (see `Children.resumeCutOff`). */
  cutOff?: boolean;
  /** Connected window has already been notified about this cut-off child, so later reconnects stay quiet while `cutOff` still lets it transfer on end. */
  cutOffNotified?: boolean;
  /** Paused at shutdown: still belongs to an ending window's transferable work, but never auto-resume it. */
  pausedOnClose?: boolean;
  /** `from` is missing on runs saved before senders were recorded. `sent`: what Pi queued, when it rewrote `text` (a `/skill:` line becomes the skill itself). */
  guidance: Guidance[];
}
export type QueuedWindowReport = { text: string; id?: string };
export type Guidance = { text: string; date: number; state: 'queued' | 'delivered' | 'undelivered'; from?: 'user' | 'manager'; sent?: string };
export function isRun(value: unknown): value is RunInfo {
  return record(value) && ['id', 'task', 'cwd', 'model', 'thinking', 'parentSession'].every(k => typeof value[k] === 'string')
    && typeof value.id === 'string' && /^[a-zA-Z0-9-]+$/.test(value.id)
    && runStates.includes(value.state as RunState) && typeof value.started === 'number' && Number.isFinite(value.started)
    && (value.ended === undefined || typeof value.ended === 'number')
    && (value.title === undefined || typeof value.title === 'string')
    && (value.sessionFile === undefined || typeof value.sessionFile === 'string')
    && (value.pendingReport === undefined || typeof value.pendingReport === 'string')
    && (value.report === undefined || typeof value.report === 'string')
    && (value.inheritedFrom === undefined || typeof value.inheritedFrom === 'string')
    && (value.pendingRelease === undefined || typeof value.pendingRelease === 'string')
    && (value.returnToMain === undefined || typeof value.returnToMain === 'boolean')
    && (value.machine === undefined || typeof value.machine === 'string' && !!value.machine)
    && (value.homeWindow === undefined || typeof value.homeWindow === 'string' && /^[a-zA-Z0-9-]+$/.test(value.homeWindow))
    && (value.computer === undefined || typeof value.computer === 'boolean')
    && (value.connected === undefined || typeof value.connected === 'boolean')
    && (value.cutOff === undefined || typeof value.cutOff === 'boolean')
    && (value.cutOffNotified === undefined || typeof value.cutOffNotified === 'boolean')
    && (value.pausedOnClose === undefined || typeof value.pausedOnClose === 'boolean')
    && (value.window === undefined || record(value.window) && typeof value.window.pid === 'number' && (value.window.session === undefined || typeof value.window.session === 'string')
      && (value.window.after === undefined || typeof value.window.after === 'number')
      && (value.window.persistent === undefined || typeof value.window.persistent === 'boolean')
      && (value.window.completing === undefined || typeof value.window.completing === 'boolean'))
    && (value.queuedReports === undefined || Array.isArray(value.queuedReports) && value.queuedReports.every(r => record(r) && typeof r.text === 'string'
      && (r.id === undefined || typeof r.id === 'string')))
    && (value.handoff === undefined || record(value.handoff) && isFinishReason(value.handoff.reason)
      && (value.handoff.text === undefined || typeof value.handoff.text === 'string')
      && (value.handoff.delivered === undefined || typeof value.handoff.delivered === 'boolean')
      && (value.handoff.unread === undefined || Array.isArray(value.handoff.unread) && value.handoff.unread.every(text => typeof text === 'string')))
    && typeof value.depth === 'number' && Number.isInteger(value.depth) && value.depth >= 1
    && (value.parentId === undefined || typeof value.parentId === 'string')
    && Array.isArray(value.guidance) && value.guidance.every(g => record(g) && typeof g.text === 'string' && typeof g.date === 'number' && ['queued', 'delivered', 'undelivered'].includes(String(g.state)) && (g.from === undefined || g.from === 'user' || g.from === 'manager') && (g.sent === undefined || typeof g.sent === 'string'));
}
export const isActiveRun = (run: RunInfo) => run.state === 'running' || run.state === 'waiting' || run.state === 'stopping' || run.state === 'paused';
/** A connected window belongs to its Pi process only until handoff. A machine owns its runs even after they end. */
export const placement = (run: RunInfo) => run.machine ? 'machine' : run.window && isActiveRun(run) ? 'window' : 'here';

const suffix = '.optchat.json';
/** Run `id`'s record in this profile, as saved; throws if it is missing or invalid. */
export function readRun(profileDirectory: string, id: string): RunInfo {
  const root = join(profileDirectory, 'runs');
  return readRecord(root, id, !existsSync(join(root, id + suffix)));
}
function readRecord(root: string, id: string, remote: boolean): RunInfo {
  const directory = remote ? join(root, 'remote') : root;
  const run: unknown = JSON.parse(readFileSync(join(directory, id + suffix), 'utf8'));
  if (record(run) && run.depth === undefined) run.depth = 1;
  if (!isRun(run) || run.id !== id || !!run.machine !== remote) throw new Error('Invalid metadata');
  // Never follow a stored transcript pointer outside this profile's run directory.
  if (run.sessionFile) run.sessionFile = join(directory, basename(run.sessionFile));
  return run;
}

/** Every run saved in this profile, connected windows included; one that can't be read is left out. */
export function readRuns(profileDirectory: string, warn?: (message: string) => void): RunInfo[] {
  const root = join(profileDirectory, 'runs');
  const runs: RunInfo[] = [];
  for (const directory of [root, join(root, 'remote')]) {
    if (!existsSync(directory)) continue;
    for (const file of readdirSync(directory)) {
      if (!file.endsWith(suffix)) continue;
      try { runs.push(readRecord(root, file.slice(0, -suffix.length), directory !== root)); }
      catch { warn?.(`Could not read run metadata: ${file}`); }
    }
  }
  return runs;
}
