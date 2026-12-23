import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { atomicWrite } from './store.ts';
import { record } from './core/cache.ts';
import { COMPLETED_TYPE, HANDOFF_TYPE, MAIN_GUIDANCE, REPORT_TYPE, textContent } from './transcript.ts';
import { isFinishReason, readRuns, isActiveRun, placement, type FinishReason, type Guidance, type RunInfo, type RunState } from './run-record.ts';

export { isActiveRun, placement, readRun, runStates, type FinishReason, type Guidance, type RunInfo, type RunState } from './run-record.ts';

/** How a run's reports and messages start: `[id]`, or `[id · title]` (see `HEAD` in report-message.ts). */
export const reportHead = (run: { id: string; title?: string }) => `[${run.id}${run.title ? ` · ${run.title}` : ''}]`;
/** The text the agent receives, which is how Pi's queue and the session know the message. */
export const sentText = (g: Guidance) => g.sent ?? g.text;
const moves: Record<RunState, readonly RunState[]> = {
  running: ['waiting', 'paused', 'stopping', 'completed', 'failed', 'stopped', 'interrupted'],
  waiting: ['running', 'paused', 'stopping', 'completed', 'failed', 'stopped', 'interrupted'],
  paused: ['running', 'stopping', 'failed', 'stopped', 'interrupted'],
  stopping: ['stopped', 'failed', 'interrupted'],
  // A finished run only takes the outcome of a connected handoff.
  completed: ['interrupted'], failed: ['completed', 'interrupted'], stopped: ['completed', 'interrupted'], interrupted: ['completed'],
};
/** Every run state change goes through here, so a late stop cannot rewrite a finished run. Returns whether the run is now in `to` (true for a repeat, so a second stop can still abort a child that ignored the first). */
export function transition(run: RunInfo, to: RunState) {
  if (run.state !== to && !moves[run.state].includes(to)) return false;
  run.state = to; return true;
}
/** Live and working: a paused run is neither running nor finished. */
export const isRunning = (run: RunInfo) => isActiveRun(run) && run.state !== 'paused';
/** Messages queued for a run that it never read. */
export const undelivered = (run: RunInfo) => run.guidance.filter(g => g.state === 'undelivered').map(g => g.text);
/** A run's saved session, or undefined if it is missing or unreadable. */
export function savedSession(run: RunInfo) {
  try { return run.sessionFile && existsSync(run.sessionFile) ? SessionManager.open(run.sessionFile) : undefined; } catch { return undefined; }
}

/** Whether process `pid` still runs (on this machine; windows connect over a local socket). */
export function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return record(error) && error.code === 'EPERM'; }
}
/** What a connected window in its own process tells the owner about itself (see `RunInfo.window`).
 * `receives`: the window handles incoming `message` events from the owner (absent on pi-optchat 0.12.2 and earlier).
 * `completing`: `/complete` is already writing its handoff, so the owner must not send it guidance or reports.
 * `persistent`: disconnects suspend the window instead of ending it until `/complete` or an explicit `endWindow`. */
export type RemoteWindow = Pick<RunInfo, 'id' | 'task' | 'cwd' | 'model' | 'thinking' | 'title'> & NonNullable<RunInfo['window']> & { receives?: boolean };
export function isRemoteWindow(value: unknown): value is RemoteWindow {
  return record(value) && ['id', 'task', 'cwd', 'model', 'thinking'].every(k => typeof value[k] === 'string') && /^[a-zA-Z0-9-]+$/.test(String(value.id))
    && Number.isSafeInteger(value.pid) && (value.title === undefined || typeof value.title === 'string')
    && (value.session === undefined || typeof value.session === 'string' && value.session.endsWith('.jsonl'))
    && (value.after === undefined || typeof value.after === 'number')
    && (value.receives === undefined || typeof value.receives === 'boolean')
    && (value.persistent === undefined || typeof value.persistent === 'boolean')
    && (value.completing === undefined || typeof value.completing === 'boolean');
}
/** Only the run's own conversation (see `RunInfo.window`). Once a window ends, only read the copy: Pi can reuse the live file. */
export function runMessages(run: RunInfo): AgentMessage[] {
  const file = run.sessionFile ?? (placement(run) === 'window' ? run.window?.session : undefined);
  if (!file || !existsSync(file)) return [];
  const messages = sessionMessages(file), after = run.window?.after;
  return after === undefined ? messages : messages.filter(message => message.timestamp >= after);
}
/** What a window that ended with `/complete` sends the owner (or queues for the next one): its handoff text plus any unread guidance/reports. */
export interface RemoteHandoff { text?: string; undelivered?: string[]; unread?: string[] }
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
const isRemoteHandoff = (value: unknown): value is RemoteHandoff => record(value)
  && (value.text === undefined || typeof value.text === 'string')
  && (value.undelivered === undefined || isStringList(value.undelivered))
  && (value.unread === undefined || isStringList(value.unread));
/** A window that found no owner keeps itself here, in the profile directory, for the next owner to take: `reason` once it has
 * ended, with `text` if it wrote its own handoff (and `undelivered`/`unread` for messages it never read). One without a reason whose process is gone was killed. */
export type QueuedWindow = RemoteWindow & RemoteHandoff & { reason?: FinishReason };
const isQueuedWindow = (value: unknown): value is QueuedWindow => record(value)
  && (value.reason === undefined || isFinishReason(value.reason)) && isRemoteHandoff(value) && isRemoteWindow(value);
const queue = (profileDirectory: string) => join(profileDirectory, 'remote-windows');
export const queueWindow = (profileDirectory: string, window: QueuedWindow) => atomicWrite(join(queue(profileDirectory), `${window.id}.json`), JSON.stringify(window));
export const unqueueWindow = (profileDirectory: string, id: string) => rmSync(join(queue(profileDirectory), `${id}.json`), { force: true });
export function queuedWindows(profileDirectory: string): QueuedWindow[] {
  const dir = queue(profileDirectory);
  return (existsSync(dir) ? readdirSync(dir) : []).filter(file => file.endsWith('.json')).flatMap(file => {
    try {
      const value: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      return isQueuedWindow(value) && file === `${value.id}.json` ? [value] : [];
    } catch { return []; }
  });
}

/** A connected run that has ended but whose handoff summary has not reached the main agent yet. */
export const isHandingOff = (run: RunInfo) => !isActiveRun(run) && !!run.handoff && !run.handoff.delivered;
export const CUT_OFF = 'Pi closed before this agent finished. Its partial transcript is retained.';
const windowOf = (details: unknown) => typeof details === 'object' && details !== null && 'window' in details && typeof details.window === 'string' ? details.window : undefined;

/** A queued handoff can arrive after its file was reused. A completion on another branch is not our end.
 * Older windows tagged only the handoff request, not the completion marker itself. */
export function windowEntries(file: string, id: string, after?: number) {
  const own = [];
  let handoff: string | undefined;
  for (const entry of parseSessionEntries(readFileSync(file, 'utf8'))) {
    if (entry.type === 'custom_message' && entry.customType === HANDOFF_TYPE) handoff = windowOf(entry.details);
    if (entry.type === 'custom' && entry.customType === COMPLETED_TYPE) {
      if ((windowOf(entry.data) ?? handoff) === id) break;
      handoff = undefined;
    }
    if (entry.type === 'session' || after === undefined || (entry.type === 'message' ? entry.message.timestamp : Date.parse(entry.timestamp)) >= after) own.push(entry);
  }
  return own;
}

/**
 * Messages saved in a session file. Drops `optchat-report` entries drained into a remote window's closing `/complete`
 * handoff turn: Pi's steering queue can drain one or more unread messages after `HANDOFF_TYPE` when `/complete` aborts
 * an active turn (hidden from the model by `rpc-window.ts`'s `context()`), so the compactor and `zoom` never mistake
 * them for guidance the agent actually read. Each remote window tags its `HANDOFF_TYPE` and `REPORT_TYPE` entries with
 * its window ID, so reopening a session after an interrupted `/complete` (no `COMPLETED_TYPE` marker) starts a fresh
 * window ID whose subsequent delivered guidance is always kept.
 */
export function sessionMessages(file: string): AgentMessage[] {
  // A live agent may still be writing. SessionManager.open can initialize or migrate the file.
  const entries = parseSessionEntries(readFileSync(file, 'utf8'));
  let handoffWindow: string | null | undefined;
  return entries.flatMap(entry => {
    if (entry.type === 'custom_message' && entry.customType === HANDOFF_TYPE) { handoffWindow = windowOf(entry.details) ?? null; return []; }
    if (entry.type === 'custom' && entry.customType === COMPLETED_TYPE) { handoffWindow = undefined; return []; }
    if (entry.type === 'message') return [entry.message];
    // Main-agent guidance in a remote window is saved as an `optchat-report` custom message (rpc-window.ts); keep only that
    // here so subagent reports aren't misattributed as user messages in handoffs or zoom.
    if (entry.type === 'custom_message' && entry.customType === REPORT_TYPE && textContent(entry.content).startsWith(MAIN_GUIDANCE)) {
      const reportWindow = windowOf(entry.details);
      if (handoffWindow !== undefined && (handoffWindow === null ? reportWindow === undefined : reportWindow === handoffWindow)) return [];
      return [{ role: 'user' as const, content: entry.content, timestamp: Date.parse(entry.timestamp) }];
    }
    return [];
  });
}

/** Top-level subagents share the same main agent across Pi sessions. Windows and desktop tasks are not ordinary peers. */
export const isSibling = (a: RunInfo, b: RunInfo) => a.id !== b.id && !a.connected && !b.connected && !a.computer && !b.computer
  && a.machine === b.machine && a.parentId === b.parentId && (a.parentId !== undefined || a.homeWindow === b.homeWindow);

export function requireLocal(run: RunInfo) {
  if (placement(run) === 'machine') throw new Error(`${run.id} runs on ${run.machine} and cannot be managed locally.`);
}

/** Remember why a run ended before shutdown or crash recovery overwrites its state. */
export function markForRestart(run: RunInfo) {
  if (run.state === 'running' || run.state === 'waiting') run.cutOff = true;
  else if (run.state === 'paused') run.pausedOnClose = true;
}

/** Metadata sits beside the SDK's canonical child transcripts, inside this profile. */
export class RunHistory {
  readonly records = new Map<string, RunInfo>();
  readonly warnings: string[] = [];
  private readonly directory: string;
  constructor(profileDirectory: string) {
    this.directory = join(profileDirectory, 'runs');
    // Home owns the profile and no links are open yet. A crash can leave interrupted downloads behind.
    const remote = join(this.directory, 'remote');
    if (existsSync(remote)) for (const file of readdirSync(remote)) {
      if (!file.endsWith('.part')) continue;
      try { rmSync(join(remote, file), { force: true, maxRetries: 3 }); }
      catch (error) { this.warnings.push(`Could not discard remote transcript ${file}: ${String(error)}`); }
    }
    const files = existsSync(this.directory) ? readdirSync(this.directory) : [];
    for (const run of readRuns(profileDirectory, warning => this.warnings.push(warning))) {
      this.records.set(run.id, run);
      if (placement(run) === 'machine') continue;
      try {
        // A window in its own process outlives the owner that registered it: it hands off when it ends, to whoever owns the profile then.
        // A persistent window stays open across process stops until `/complete` or an explicit `endWindow`, unless `/complete` was already under way.
        const keepOpen = !!run.window && (alive(run.window.pid) || !!run.window.persistent && !run.window.completing);
        if (isActiveRun(run) && !keepOpen) {
          if (run.connected) run.handoff ??= { reason: 'owner-stopped' };
          else markForRestart(run);
          transition(run, 'interrupted'); run.ended = Date.now();
          run.report = CUT_OFF;
          for (const g of run.guidance) if (g.state === 'queued') g.state = 'undelivered';
          this.save(run);
        }
      } catch { this.warnings.push(`Could not recover run metadata: ${run.id}`); }
    }
    const known = new Set([...this.records.values()].map(r => r.sessionFile));
    // Make pre-inspector child sessions browsable without pretending to know their parent session.
    for (const file of files.filter(f => f.endsWith('.jsonl') && !known.has(join(this.directory, f)))) {
      try {
        const manager = SessionManager.open(join(this.directory, file));
        const messages = manager.getEntries().flatMap(e => e.type === 'message' ? [e.message] : []);
        const first = messages.find(m => m.role === 'user'), last = messages.findLast(m => m.role === 'assistant');
        const content = first?.role === 'user' ? textContent(first.content) : 'Historical child session';
        const task = content.includes('\n\nYour task:\n') ? content.split('\n\nYour task:\n').slice(1).join('\n\nYour task:\n') : content;
        const run: RunInfo = { id: manager.getSessionId(), task, cwd: manager.getCwd(), model: last?.role === 'assistant' ? last.model : 'unknown',
          thinking: 'unknown', parentSession: '', depth: 1, sessionFile: join(this.directory, file), started: first?.timestamp ?? 0,
          ended: last?.timestamp, state: last?.role === 'assistant' && last.stopReason === 'stop' ? 'completed' : 'interrupted', guidance: [] };
        this.records.set(run.id, run); this.save(run);
      } catch { this.warnings.push(`Could not read historical child: ${file}`); }
    }
  }
  onSave?: (run: RunInfo) => void;
  onRemove?: (id: string) => void;
  private persist(run: RunInfo) {
    atomicWrite(join(this.directory, run.machine ? 'remote' : '.', `${run.id}.optchat.json`), JSON.stringify(run));
  }
  save(run: RunInfo) {
    // Pi reserves the filename at launch for crash recovery but writes nothing until the first turn.
    if (!isActiveRun(run) && run.sessionFile && !existsSync(run.sessionFile)) delete run.sessionFile;
    this.persist(run);
    this.records.set(run.id, run); this.onSave?.(run);
  }
  /** The outbox now owns the result. Clearing this worker-only marker needs no second projection to Home. */
  clearPendingReport(run: RunInfo) {
    delete run.pendingReport;
    this.persist(run);
  }
  /** The transcript goes first: left behind, it would come back at the next start as a historical child. */
  remove(id: string) {
    const run = this.records.get(id);
    if (run) requireLocal(run);
    const file = run?.sessionFile;
    if (file) rmSync(file, { force: true });
    rmSync(join(this.directory, `${id}.optchat.json`), { force: true });
    this.records.delete(id); this.onRemove?.(id);
  }
  forget(machine: string, id: string) {
    if (this.records.get(id)?.machine !== machine) return;
    rmSync(join(this.directory, 'remote', `${id}.jsonl`), { force: true });
    rmSync(join(this.directory, 'remote', `${id}.optchat.json`), { force: true });
    this.records.delete(id);
  }
  /** Main can read any run. A subagent can read siblings and descendants, not its siblings' children. */
  canRead(readerId: string | undefined, targetId: string) {
    const target = this.records.get(targetId);
    if (!target || readerId === targetId) return false;
    if (readerId === undefined) return true;
    const reader = this.records.get(readerId);
    if (!reader) return false;
    if (isSibling(reader, target)) return true;
    const seen = new Set([targetId]);
    for (let id = target.parentId; id && !seen.has(id); id = this.records.get(id)?.parentId) {
      if (id === readerId) return true;
      seen.add(id);
    }
    return false;
  }
  descendants(id: string) {
    const result: RunInfo[] = [], visited = new Set([id]);
    const visit = (parent: string) => {
      for (const run of this.records.values()) {
        if (run.parentId !== parent || visited.has(run.id)) continue;
        visited.add(run.id); result.push(run); visit(run.id);
      }
    };
    visit(id);
    return result;
  }
  list() {
    const sorted = [...this.records.values()].sort((a, b) => Number(isActiveRun(b)) - Number(isActiveRun(a)) || b.started - a.started || a.id.localeCompare(b.id));
    const descendants = new Map<string, RunInfo[]>();
    for (const run of sorted) if (run.parentId) {
      const siblings = descendants.get(run.parentId) ?? []; siblings.push(run); descendants.set(run.parentId, siblings);
    }
    const result: RunInfo[] = [], visited = new Set<string>();
    const visit = (run: RunInfo) => {
      if (visited.has(run.id)) return;
      visited.add(run.id); result.push(run);
      for (const child of descendants.get(run.id) ?? []) visit(child);
    };
    for (const run of sorted) if (!run.parentId || !this.records.has(run.parentId)) visit(run);
    for (const run of sorted) visit(run); // Keep even malformed/orphaned old trees visible.
    return result;
  }
}
