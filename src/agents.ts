import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { SessionManager, type createAgentSession, type AgentSession, type AgentSessionEvent, type InputSource, type ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import { batchPeers, windowHandoff, cutOffChildren, RESTARTED } from './prompts.ts';
import type { probeComputer } from './computer.ts';
import { computerAvailability, computerTool, requireComputer, openComputerSession, type ComputerTask } from './computer-session.ts';
import { abortable, HOME_SPAWN, modelsTool, openSubagentSession, SPAWN, type ChildSession, type Task } from './child-session.ts';
import { memoryTools } from './tools.ts';
import { completeWindowTool } from './window-tools.ts';
import { parseSkillBlocks } from './skills.ts';
import { noteRefusal } from './limits.ts';
import type { Memory } from './memory.ts';
import { memoryGeneration } from './replica-sync.ts';
import { childMemory, type ChildMemory } from './memory-replica.ts';
import type { Report, ReportOptions } from './pending-reports.ts';
import type { ModelChoice, ProfileConfig } from './profiles.ts';
import { childInput, formatWindowOpened } from './core/messages.ts';
import { alive, markForRestart, runMessages, windowEntries, placement, requireLocal, CUT_OFF, reportHead, RunHistory, isActiveRun, isRunning, isSibling, transition, savedSession, undelivered, sentText, queuedWindows, unqueueWindow, type Guidance, type RemoteHandoff, type RemoteWindow, type RunInfo, type RunState, type FinishReason } from './runs.ts';
import { Adoption, type WindowDestination } from './adoption.ts';
import { ReportBatch, type ChildReport, type HoldReports } from './report-batch.ts';
import { atomicWrite, publishFile } from './store.ts';
import { UsageLedger } from './usage.ts';
import { AGENT_OPENED_WINDOW, fullChat, runLabel, runTranscript, textContent } from './transcript.ts';
import { Type, type Static } from 'typebox';
import { result, runPage, type PageRequest } from './core/tools.ts';
import type { RemoteHome } from './remote/home.ts';
import type { Event as RemoteEvent, ResolvedRoot } from './remote/protocol.ts';
import { HANDOFF_TIMEOUT, handoffText, withUndelivered, type HandoffEvidence } from './handoff.ts';
import { DEFAULT_SETTINGS } from './settings.ts';
import { oneLine } from './inspector.ts';
import type { WindowTitleOptions } from './window-client.ts';

export type { Task, ReportOptions };
export interface LiveRun {
  session: AgentSession; info: RunInfo; updated: number; streaming?: AgentMessage;
  tools: Map<string, { name: string; args: unknown; output?: unknown; started: number }>;
  pendingReports: string[]; pendingGuidance: Guidance[]; wake?: () => void; completion?: Promise<void>; primed?: Promise<unknown>;
  /** Set by the user's interrupt: the queued guidance the run continues with once its current step is aborted; with none, it pauses. */
  interruption?: Guidance[];
  /** Guidance just handed to session.prompt(): the next user message is it, as Pi may rewrite the text (a /skill: line becomes the skill). */
  prompting?: Guidance;
  /** Every steer into Pi's queue, one at a time, so each knows which queued text is its own (see `steer`). */
  steering: Promise<unknown>;
  /** Messages being steered back into Pi's queue after it was cleared; other queue changes wait for it. */
  requeueing?: Promise<void>;
  /** Shared by the children of one spawn whose reports are delivered together, in spawn order. */
  batch?: ReportBatch;
  /** Final delivery waits for the new parent to open or fail. */
  adoption?: Promise<void>;
  /** Why stop() ended it; the first stop wins. Unset for a connected run: its handoff says how it ended, and it cannot be resumed. */
  stoppedBy?: StopCause;
  /** Queued by complete_window: finish with a normal handoff once the turn succeeds. */
  completeQueued?: boolean;
}
/** `parent`: its parent agent was stopped, or ended while it still worked. `pi`: Pi closed or reloaded while it was paused (working runs are cut off and resumed instead); a paused child whose parent still works gets `parent`, since close() stops that parent, which marks its descendants first. */
type StopCause = 'user' | 'parent' | 'pi' | 'desktop';
// Said plainly: the aborted request's own error names no cause and reads as a failure.
const STOPPED: Record<StopCause, string> = {
  user: 'Stopped by the user. They ended it on purpose, so it did not fail: do not redo or delegate this task again unless they ask. Its chat is kept, so tell resumes it where it stopped.',
  desktop: 'Stopped because the desktop lost its Home connection or computer use was disabled. It will not resume automatically.',
  parent: 'Stopped because its parent agent stopped or ended. Its chat is kept, so tell resumes it where it stopped.',
  pi: 'Stopped because Pi closed or reloaded while it waited for the user. It is not resumed on its own; its chat is kept, so tell resumes it where it stopped.',
};
const stoppedReport = (cause: StopCause, text = '') => `${STOPPED[cause]}${text ? `\n\nIts last message before the stop:\n${text}` : ''}`;
interface Options { parentSession?: string; usage?: UsageLedger; createSession?: typeof createAgentSession;
  now?: () => number;
  /** A worker may use its desktop only for the lifetime of a live Home grant. */
  allowComputer?: boolean;
  desktopSignal?: AbortSignal;
  probeComputer?: typeof probeComputer;
  /** The profile's folder where the children's answers keep the subscription's limits (limits.ts): the headers of each, and the refusal one ends in. */
  limits?: string;
  /** Names of the built-in extensions the main session loaded (see `loadedBuiltins`). */
  builtins?: () => Iterable<string>;
  /** Journals the reports a main-agent spawn has so far while its other children still run (none: the batch was delivered), so a crash cannot lose them. */
  hold?: HoldReports;
  /** Worker roots report even during shutdown. Their parent isn't a local run. */
  rootReport?: (runId: string, report: Report, batch?: string) => void;
  /** Read on every spawn, so a changed profile setting applies to the next one. Missing settings take their defaults. */
  settings?: () => Partial<ProfileConfig>;
  completedLabel?: string;
  /** The compactor's handoff, when the window can't write its own. */
  summarizeHandoff?: (run: RunInfo, messages: AgentMessage[], descendants?: HandoffEvidence[], signal?: AbortSignal) => Promise<string>;
  /** How long a window may take to write its handoff before the compactor writes it; 5 minutes by default. */
  windowHandoffTimeout?: number }

/** A task's cwd may start with `~` and may be relative to the spawning agent's directory. */
export const taskDirectory = (cwd: string, path = '.', windows = process.platform === 'win32') =>
  resolve(cwd, path.replace(windows ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/, homedir()));
/** Resolves once the session's model starts answering, or its request ends without an answer. */
const answering = (session: AgentSession) => new Promise<void>(resolve => {
  const off = session.subscribe(event => {
    if (event.type === 'message_update' || event.type === 'agent_end' || event.type === 'message_end' && event.message.role === 'assistant') { off(); resolve(); }
  });
});

/** What a run interrupted with messages queued continues with: the user's interrupt, so windows show it as theirs. */
export const INTERRUPTED = 'Interrupted by the user:\n\n';
const interruptedWith = (texts: string[]) => `${INTERRUPTED}${texts.join('\n\n')}`;

/** How far a run nests below a chat the user talks to. A connected window is such a chat, like the main one: its record says depth 1, its children are level 1 too. */
const level = ({ depth, connected }: Pick<RunInfo, 'depth' | 'connected'>) => connected ? depth - 1 : depth;
const desktopInterrupted = (id: string) => `Desktop task ${id} was cut off. Use tell to resume it explicitly.`;
const survivesWindow = (run: RunInfo) => run.cutOff || run.pausedOnClose || run.state === 'running' || run.state === 'waiting' || run.state === 'paused';

const originNote = (run?: RunInfo) => run?.inheritedFrom && !run.parentId
  ? `\n\n(Started by connected window ${run.inheritedFrom}, which has ended. This agent now reports to you.)` : '';

const finalAnswer = (run: RunInfo, deleted = false) => `${reportHead(run)} ${run.report}${deleted ? '' : `\n\n${fullChat(run.id)}`}`;

export class Children {
  private readonly running = new Map<string, LiveRun>();
  /** Windows in their own Pi that are connected now, by run ID: see connectWindow(). */
  private readonly windows = new Map<string, { send: (text: string) => boolean; receives: boolean; close?: () => void }>();
  /** Remote windows currently writing their /complete handoff, so tell refuses them even if they reconnect. */
  private readonly completingWindows = new Set<string>();
  readonly history: RunHistory;
  remote?: RemoteHome;
  private readonly listeners = new Set<() => void>();
  private closing = false;
  private launching = 0;
  private readonly resuming = new Set<string>();
  private readonly deleting = new Set<string>();
  private settling = 0;
  private readonly launches = new Set<Promise<unknown>>();
  private readonly completions = new Set<Promise<void>>();
  /** Aborted when Pi starts closing: see deferHandoffs(). */
  private readonly deferring = new AbortController();
  private readonly memory: ChildMemory;
  private desktop: ReturnType<typeof computerAvailability>;
  constructor(memory: Memory | ChildMemory, private readonly registry: ModelRegistry,
    private readonly choice: () => ModelChoice, private readonly instructions: () => string,
    private readonly report: (text: string, options?: ReportOptions) => Promise<void>, private readonly warn: (text: string) => void,
    private readonly profileDirectory: string, private readonly options: Options = {}) {
    this.memory = childMemory(memory, profileDirectory);
    this.desktop = computerAvailability(options.probeComputer, this.deferring.signal);
    this.history = new RunHistory(profileDirectory);
    for (const warning of this.history.warnings) warn(warning);
    for (const run of this.history.records.values()) {
      if (placement(run) === 'machine' || !run.sessionFile || !options.usage) continue;
      try {
        const manager = SessionManager.open(run.sessionFile);
        options.usage.backfill(manager.getEntries(), run.parentSession, 'subagent', run.id);
      } catch (error) { warn(`Could not backfill child usage for ${run.id}: ${String(error)}`); }
    }
  }
  private get settings() { return { ...DEFAULT_SETTINGS, ...this.options.settings?.() }; }
  private full(extra: number) { return this.running.size + this.launching + extra > this.settings.maxAgents; }
  /** A model named `provider/id`, as runs record it. */
  /** The models a task may name, one `provider/id` per line: every model Pi is logged in to, the profile's subagent choice marked. */
  models(provider?: string) {
    const profile = this.choice(), fallback = `${profile.provider}/${profile.model}`;
    const available = this.registry.getAvailable();
    const names = available.filter(m => !provider || m.provider === provider).map(m => `${m.provider}/${m.id}`).sort();
    if (!names.length) throw new Error(provider ? `No models for provider ${provider}. Providers: ${[...new Set(available.map(m => m.provider))].sort().join(', ') || 'none'}.` : 'No models available.');
    return names.map(name => name === fallback ? `${name}  (subagent default, thinking ${profile.thinking})` : name).join('\n');
  }
  private find(name: string) { const slash = name.indexOf('/'); return slash > 0 ? this.registry.find(name.slice(0, slash), name.slice(slash + 1)) : undefined; }
  private get projected() { return [...this.history.records.values()].filter(run => run.machine && !run.connected && isActiveRun(run)); }
  get ids() { return [...this.running.keys(), ...this.projected.map(run => run.id)]; }
  get remoteActive() { return !!this.remote?.busy || this.projected.length > 0; }
  get active() { return this.completions.size > 0 || this.launching > 0 || this.settling > 0; }
  live(id: string) { return this.running.get(id); }
  collectUsage() {
    for (const live of this.running.values()) this.options.usage?.backfill(live.session.sessionManager.getEntries(), live.info.parentSession, 'subagent', live.info.id);
  }
  messages(id: string): AgentMessage[] {
    const live = this.running.get(id);
    if (live) return [...live.session.messages, ...(live.streaming ? [live.streaming] : [])];
    const run = this.history.records.get(id);
    return run ? runMessages(run) : [];
  }
  /**
   * Every message a run has finalized, in order and never rewritten: Pi's session entries, for a live run too.
   * `session.messages` is only the model's projection, which compaction and retries replace with a shorter list.
   */
  retained(id: string): AgentMessage[] {
    const live = this.running.get(id);
    return live ? live.session.sessionManager.getEntries().flatMap(e => e.type === 'message' ? [e.message] : []) : this.messages(id);
  }
  /** A run's messages for zoom, live or finished. */
  transcript(id: string, reader?: string) {
    if (!this.history.canRead(reader, id)) return undefined;
    const live = this.running.get(id);
    if (!live) return this.messages(id);
    const retained = this.retained(id);
    // Pi puts the finalized message in session.messages before message_end listeners run, then persists that same object.
    const tail = live.streaming ?? live.session.messages.at(-1);
    return tail && !retained.includes(tail) ? [...retained, tail] : retained;
  }
  page(id: string, page: PageRequest, signal?: AbortSignal, reader?: string) {
    const run = this.history.records.get(id);
    if (!run) return;
    if (!run.machine || run.sessionFile && existsSync(run.sessionFile)) {
      const messages = this.transcript(id, reader);
      if (!messages) return;
      return { page: runPage(runTranscript(messages, run), page.offset, page.limit) };
    }
    if (!this.history.canRead(reader, id)) return;
    if (!this.remote) throw new Error(`${run.machine} is offline.`);
    return this.remote.call(run.machine, { action: 'zoom', id, page }, signal).then(page => ({ page }));
  }
  project(machine: string, source: RunInfo) {
    const { sessionFile, window, homeWindow, cutOff, ...run } = source;
    const existing = this.history.records.get(run.id);
    if (existing && existing.machine !== machine) throw new Error(`Run ID conflict: ${run.id}`);
    const projection: RunInfo = { ...run, machine, parentId: run.parentId ?? homeWindow };
    // Only a local copy of this exact finish can serve zoom. A resumed worker keeps the same run ID.
    if (existing?.sessionFile && existing.started === run.started && existing.ended === run.ended && existsSync(existing.sessionFile)) {
      projection.sessionFile = existing.sessionFile;
    }
    // Home owns the window. A worker may have missed its ending, or launched a child while disconnected.
    if (homeWindow) {
      const owner = this.history.records.get(homeWindow);
      const ended = owner?.connected && (owner.handoff || this.completingWindows.has(homeWindow));
      // A fresh worker projection without homeWindow acknowledges release. Provenance alone must not undo a later adoption.
      const releasing = existing?.pendingRelease === homeWindow;
      if (releasing || ended && survivesWindow(source)) {
        this.returnToMain(projection, homeWindow, releasing ? existing.inheritedFrom !== homeWindow : undefined);
        return projection;
      }
    }
    if (!isDeepStrictEqual(projection, existing)) this.save(projection);
    return projection;
  }
  remoteTranscriptFile(id: string) { return join(this.profileDirectory, 'runs', 'remote', `${id}.jsonl`); }
  keepRemoteTranscript(run: RunInfo, part: string) {
    const sessionFile = this.remoteTranscriptFile(run.id);
    publishFile(part, sessionFile);
    // Publish the pointer last: if interrupted before usage is durable, the next snapshot retries both.
    this.options.usage?.backfillFile(sessionFile, run.parentSession, run.id);
    this.save({ ...run, sessionFile });
  }
  forget(machine: string, id: string) { this.history.forget(machine, id); this.changed(); }
  async remoteReport({ id, parent, text, count, quiet, user }: RemoteEvent) {
    if (user) return this.memory.log('user', text, `remote:${id}`);
    if (parent && this.live(parent)?.info.connected && await this.toParent(parent, text)) return;
    if (parent) return this.toWindow(parent, text, count, id);
    await this.report(text, { id, count, quiet });
  }
  async remoteContext() { return this.context(await this.memory.view()); }
  private context(view: string) {
    return { view, generation: memoryGeneration(this.profileDirectory), settings: this.settings, choice: this.choice(), instructions: this.instructions(), session: this.options.parentSession ?? '' };
  }
  /** Subagents at work now: running, waiting for children, or stopping; not paused. */
  get working() { return [...this.running.values()].map(live => live.info).concat(this.projected).filter(run => !run.connected && isRunning(run)); }
  /** Only live conversations: a saved window record can outlast its socket. */
  get openWindows() {
    const windows = [...this.running.values()].filter(live => live.info.connected).map(live => live.info);
    for (const id of this.windows.keys()) {
      const run = this.history.records.get(id);
      if (run?.connected && !this.completingWindows.has(id)) windows.push(run);
    }
    if (this.remote) windows.push(...this.remote.openWindows);
    return windows.filter(run => !run.handoff && isActiveRun(run) && run.state !== 'stopping');
  }
  subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() { for (const listener of this.listeners) listener(); }
  private save(info: RunInfo) { this.history.save(info); this.changed(); }
  /** Registration and handoff may replace the record while the model is answering. Never save a stale copy. */
  saveWindowTitle(run: RunInfo, title: string, mode: WindowTitleOptions['mode']) {
    const current = this.history.records.get(run.id);
    if (!current?.connected || current.started !== run.started) return;
    if (mode === 'initial' && current.title) return current.title;
    const previous = current.title;
    current.title = title;
    try { this.history.save(current); }
    catch (error) { current.title = previous; throw error; }
    this.changed();
    return title;
  }
  private observe(live: LiveRun, event: AgentSessionEvent) {
    try {
      live.updated = Date.now();
      if (event.type === 'agent_start' && live.info.state === 'waiting') { transition(live.info, 'running'); this.save(live.info); }
      if (event.type === 'agent_settled') live.wake?.();
      if (event.type === 'message_update') live.streaming = event.message;
      if (event.type === 'message_end') {
        live.streaming = undefined;
      }
      if (event.type === 'turn_end' || event.type === 'agent_settled') this.options.usage?.backfill(live.session.sessionManager.getEntries(), live.info.parentSession, 'subagent', live.info.id);
      if (event.type === 'turn_end' && event.message.role === 'assistant' && this.options.limits) noteRefusal(this.options.limits, event.message.errorMessage);
      if (event.type === 'message_start' && event.message.role === 'user') {
        const text = textContent(event.message.content);
        const guidance = live.prompting ?? live.info.guidance.find(g => g.state === 'queued' && sentText(g) === text);
        live.prompting = undefined;
        if (guidance) { if (text !== guidance.text) guidance.sent = text; guidance.state = 'delivered'; this.save(live.info); }
      }
      if (event.type === 'tool_execution_start') live.tools.set(event.toolCallId, { name: event.toolName, args: event.args, started: Date.now() });
      if (event.type === 'tool_execution_update') {
        const tool = live.tools.get(event.toolCallId); if (tool) tool.output = event.partialResult;
      }
      if (event.type === 'tool_execution_end') live.tools.delete(event.toolCallId);
      this.changed();
    } catch (error) { this.warn(`Could not record subagent activity: ${String(error)}`); }
  }
  async spawn(tasks: Task[], cwd: string, signal?: AbortSignal, parentId?: string, connected = false) {
    return (await this.launch(tasks, cwd, signal, parentId, { connected })).ids;
  }
  refreshComputer() {
    this.remote?.refreshComputers();
    this.desktop = computerAvailability(this.options.probeComputer, this.deferring.signal);
    return this.computerReady;
  }
  get computerReady() {
    const { computerUse, computerLocal } = this.settings;
    return !!this.options.allowComputer && computerUse && computerLocal && new Set(this.options.builtins?.()).has('mcp') && this.desktop.check();
  }
  async computerForTurn() {
    if (this.computerReady) return true;
    if (!this.desktop.initial) return false;
    await this.desktop.initial;
    return this.computerReady; // The profile or worker grant may have changed while we waited.
  }
  get computerPolicy() {
    const { computerUse, computer, computerPermissionMode } = this.settings;
    return computerUse ? { computer, computerPermissionMode } : undefined;
  }
  get computerMachines() { return this.settings.computerUse ? this.remote?.computers ?? [] : []; }
  private desktopStartup(signal?: AbortSignal) {
    this.checkComputer();
    const signals = [this.deferring.signal];
    if (this.options.desktopSignal) signals.push(this.options.desktopSignal);
    if (signal) signals.push(signal);
    return AbortSignal.any(signals);
  }
  private async launchView(signal?: AbortSignal) {
    this.settling++;
    try { return await this.memory.launch(signal); } finally { this.settling--; }
  }
  private delegatingParent(id?: string) {
    if (!id) return;
    const parent = this.parentRun(id);
    if (parent?.state !== 'running') throw new Error('The parent is no longer running.');
    if (parent.computer) throw new Error('Computer tasks cannot delegate.');
    return parent;
  }
  async computer({ machine, ...task }: ComputerTask, cwd: string, signal?: AbortSignal, parentId?: string, root?: ResolvedRoot) {
    if (machine !== undefined && machine !== '@local') {
      const remote = this.remote;
      const targets = this.computerMachines;
      if (!remote || !targets.includes(machine)) throw new Error(`Computer use is not ready on ${machine}. Ready remote desktops: ${targets.join(', ') || 'none'}.`);
      const id = randomUUID().slice(0, 8);
      if (this.history.records.has(id)) throw new Error('Run ID collision. Retry computer.');
      const context = this.context(await this.launchView(signal));
      if (parentId && !this.delegatingParent(parentId)?.connected) throw new Error('Only Main and connected windows can target a machine.');
      return remote.call(machine, { action: 'computer', task, id, parent: parentId, context }, signal);
    }
    try {
      const startup = this.desktopStartup(signal);
      const paused = [...this.running.values()].find(({ info }) => info.computer && info.state === 'paused');
      if (paused) throw new Error(`Desktop in use by paused run ${paused.info.id}; tell ${paused.info.id} or stop it.`);
      return (await this.launch([task], cwd, startup, parentId, { computer: true, root })).ids[0];
    } catch (error) {
      const targets = !parentId || this.parentRun(parentId)?.connected ? this.computerMachines : [];
      if (!targets.length || signal?.aborted) throw error;
      throw new Error(`Local desktop: ${error instanceof Error ? error.message : String(error)} Ready remote desktops (machine): ${targets.join(', ')}.`);
    }
  }
  private adoption(ids: string[], caller?: string, homeOwner?: string) {
    return new Adoption(this.history, ids, caller, id => {
      if (this.deleting.has(id) || this.resuming.has(id)) throw new Error(`${id} is being deleted or resumed.`);
      return this.live(id);
    }, homeOwner);
  }
  /** The spawn tools' answer, saying how this spawn's reports will come back. */
  async start(tasks: Task[], cwd: string, signal?: AbortSignal, parentId?: string, adopt?: string[], target?: string | ResolvedRoot) {
    if (typeof target === 'string') {
      const machine = target;
      const remote = this.remote;
      if (!remote) throw new Error(`Unknown machine: ${machine}. No machine link is configured.`);
      if (parentId && !this.parentRun(parentId)?.connected) throw new Error('Only Main and connected windows can target a machine.');
      const ids = tasks.map(() => randomUUID().slice(0, 8));
      if (new Set(ids).size !== ids.length || ids.some(id => this.history.records.has(id))) throw new Error('Run ID collision. Retry spawn.');
      const context = this.context(await this.launchView(signal));
      return remote.call(machine, { action: 'spawn', ids, tasks, parent: parentId, adopt, context }, signal);
    }
    const root = target;
    if (adopt) {
      if (tasks.length !== 1) throw new Error('With adopt, supply exactly one task to manage the adopted subagents.');
      const adoption = this.adoption(adopt, parentId, root?.parent);
      try {
        const { ids } = await this.launch(tasks, cwd, signal, parentId, { adoption, root });
        return `Started: ${ids[0]}. It takes over active work from ${adopt.join(', ')} and receives any finished results. Its report will arrive automatically.`;
      } finally { adoption.release(); }
    }
    const { ids, grouped } = await this.launch(tasks, cwd, signal, parentId, { root });
    return `Started: ${ids.join(', ')}. ${grouped && ids.length > 1 ? 'Their reports will arrive together, as one message, once all of them have finished.' : 'Reports will arrive automatically.'}`;
  }
  private async launch(tasks: Task[], cwd: string, signal: AbortSignal | undefined, parentId: string | undefined,
    { connected = false, computer = false, adoption, root }: { connected?: boolean; computer?: boolean; adoption?: Adoption; root?: ResolvedRoot }) {
    for (const directory of tasks.map(t => taskDirectory(cwd, t.cwd))) if (!existsSync(directory) || !statSync(directory).isDirectory()) throw new Error(`No such directory: ${directory}`);
    const profile = computer ? this.settings.computer ?? this.choice() : this.choice();
    const runs = [];
    for (const task of tasks) {
      const name = task.model ?? `${profile.provider}/${profile.model}`, model = this.find(name);
      // Home's default may not be signed in here. Like Pi, allow async discovery beyond the registry snapshot.
      if (!model || !this.registry.hasConfiguredAuth(model) && !await this.registry.getProviderAuth(model.provider)) {
        const available = this.registry.getAvailable().map(m => `${m.provider}/${m.id}`).join(', ');
        throw new Error(`${computer ? 'Computer' : 'Subagent'} model unavailable: ${name}. Models you can use: ${available || 'none'}.`);
      }
      runs.push({ ...task, model, thinking: task.thinking ?? profile.thinking });
    }
    if (this.closing) throw new Error('Profile is closing.');
    const view = root ? root.context.view : await this.launchView(signal);
    const parent = this.delegatingParent(parentId);
    const depth = parent ? level(parent) + 1 : 1;
    const cancelled = () => this.closing || !!parent && (this.parentRun(parent.id)?.state !== 'running' || level(parent) + 1 !== depth);
    const { subagentLevels, maxAgents, groupReports } = this.settings;
    adoption?.plan(depth, subagentLevels);
    if (depth > subagentLevels) throw new Error(`Delegation depth limit reached: this profile allows ${subagentLevels} level${subagentLevels === 1 ? '' : 's'} of subagents.`);
    if (this.closing) throw new Error('Profile is closing.');
    if (this.full(tasks.length)) throw new Error(`Profile limit: at most ${maxAgents} active agents, including parents and descendants. Reduce the batch or continue without delegating.`);
    const { launched, adopted } = await this.track(this.launchBatch({ tasks: runs, cwd, depth, parentId, connected, computer, signal, cancelled, root,
      ready: parent => adoption?.commit({ parentId: parent.id, depth: parent.depth }, subagentLevels, groupReports, (child, owner, nextBatch) => this.detach(child, owner, nextBatch)) }));
    // Grouped, the last child of this spawn to finish delivers every report; otherwise each reports on its own.
    const ids = launched.map(c => c.info.id);
    // Even a single grouped child queues a pause note as a report instead of steering a busy parent.
    const batch = groupReports && !connected ? new ReportBatch(ids) : undefined;
    // Siblings on one model and directory send the same system prompt, tools and view. Anthropic can't read a cache entry
    // still being written, so their first requests wait until the first sibling starts answering and read its entry instead.
    const [first] = launched, answered = launched.length > 1 && first.session.model?.api === 'anthropic-messages' ? answering(first.session) : undefined;
    for (const live of launched) {
      live.batch = batch;
      const note = adopted ?? batchPeers(launched.filter(other => isSibling(live.info, other.info)).map(other => runLabel(other.info)));
      const work = this.execute(live, childInput({ view, note, task: live.info.task })).catch(error => this.warn(`Subagent completion failed: ${String(error)}`))
        .finally(() => { this.completions.delete(work); this.changed(); });
      if (live === first && answered) for (const sibling of launched.slice(1)) if ((['model', 'thinking', 'cwd'] as const).every(k => sibling.info[k] === first.info[k])) sibling.primed = Promise.race([answered, work]);
      this.completions.add(work);
      live.completion = work;
    }
    this.changed();
    return { ids, grouped: batch !== undefined };
  }
  /** close() waits for launches, so shutdown never unlocks the profile under a child that is still opening. */
  private track<T>(launch: Promise<T>) {
    this.launches.add(launch);
    const done = () => { this.launches.delete(launch); };
    launch.then(done, done);
    return launch;
  }
  private async launchBatch({ tasks, cwd, depth, parentId, connected, computer, signal, cancelled, ready, root }: { root?: ResolvedRoot; tasks: (Omit<Task, 'model' | 'thinking'> & { model: Model<Api>; thinking: ModelChoice['thinking'] })[]; cwd: string; depth: number;
    parentId?: string; connected: boolean; computer: boolean; signal?: AbortSignal; cancelled: () => boolean; ready: (parent: RunInfo) => string | undefined }) {
    const launched: LiveRun[] = [];
    let reserved = tasks.length;
    this.launching += reserved;
    try {
      for (const task of tasks) {
        signal?.throwIfAborted();
        if (cancelled()) throw new Error('Parent or profile is stopping.');
        const id = root?.ids[launched.length] ?? randomUUID().slice(0, 8), directory = taskDirectory(cwd, task.cwd);
        const session = await this.open({ id, directory, depth, connected, computer, signal, model: task.model, thinking: task.thinking,
          sessionManager: SessionManager.create(directory, join(this.profileDirectory, 'runs')) });
        // One short line without brackets, so the `[id · title]` head of its reports stays parseable and small.
        const title = oneLine(task.title ?? '').replace(/[[\]]/g, '').trim().slice(0, 128).trimEnd();
        const info: RunInfo = { id, task: task.task, ...(title ? { title } : {}), cwd: directory, model: `${task.model.provider}/${task.model.id}`, thinking: session.thinkingLevel,
          parentSession: root?.context.session ?? this.options.parentSession ?? (parentId && this.history.records.get(parentId)?.parentSession) ?? '', homeWindow: root?.parent, parentId, depth, sessionFile: session.sessionFile, started: Date.now(), state: 'running', guidance: [], ...(computer ? { computer: true } : {}), ...(connected ? { connected: true } : {}) };
        const live: LiveRun = { session, info, updated: Date.now(), tools: new Map(), pendingReports: [], pendingGuidance: [], steering: Promise.resolve() };
        launched.push(live); this.save(info); this.running.set(id, live);
        this.launching--; reserved--;
        session.subscribe(event => this.observe(live, event));
        signal?.throwIfAborted();
        if (cancelled()) throw new Error('Parent or profile is stopping.');
      }
      return { launched, adopted: ready(launched[0].info) };
    } catch (error) {
      for (const child of launched) {
        await this.shutdown(child.session); // Extensions such as MCP close their connections and stop their server processes.
        this.dispose(child.session); this.running.delete(child.info.id);
        transition(child.info, 'failed'); child.info.ended = Date.now(); child.info.report = `Launch failed: ${String(error)}`;
        if (child.info.connected) child.info.handoff = { reason: signal?.aborted ? 'disconnected' : 'failed' };
        this.save(child.info);
        if (child.info.connected) await this.deliverHandoff(child.info).catch(error => this.warn(`Handoff saved for recovery: ${String(error)}`));
      }
      throw error;
    } finally { this.launching -= reserved; }
  }
  private checkComputer() {
    const { computerUse, computerLocal } = this.settings;
    if (!computerLocal) throw new Error('Local computer use is turned off for this profile.');
    requireComputer(this.options.allowComputer && computerUse, this.options.builtins?.());
  }
  /** New and resumed sessions have the same capabilities. Desktop tasks cannot delegate. */
  private async open(o: ChildSession & { computer?: boolean }) {
    const { id, directory, connected } = o;
    const context = { ...o, memory: this.memory, registry: this.registry, settings: () => this.settings, builtins: this.options.builtins?.() ?? [],
      instructions: this.instructions, warn: this.warn, limits: this.options.limits, now: this.options.now,
      createSession: this.options.createSession, cleanup: async (session: AgentSession) => { await this.shutdown(session); this.dispose(session); },
      tools: [...memoryTools(signal => this.memory.read(signal), (run, page, signal) => this.page(run, page, signal, id)), this.parentTool(id, connected)] };
    if (o.computer) {
      this.checkComputer();
      return openComputerSession(context, basename(this.profileDirectory), this.settings.computerPermissionMode, this.options.probeComputer);
    }
    const { subagentLevels, maxAgents } = this.settings;
    const [spawn, tell] = this.delegationTools(id, directory, subagentLevels, maxAgents);
    return openSubagentSession(context, {
      choice: this.choice, machines: () => this.remote?.machines,
      delegates: level(o) < subagentLevels, spawn, tell, models: modelsTool(provider => this.models(provider)),
      peerOrWindow: connected ? completeWindowTool(async target => this.completeSelfWindow(id, target), true) : this.peersTool(id),
      computer: pi => {
        const sync = computerTool(pi, (task, cwd, signal) => this.computer(task, cwd, signal, id));
        return async () => level(this.parentRun(id) ?? o) < this.settings.subagentLevels
          ? sync(await this.computerForTurn(), connected ? this.computerMachines : undefined) : sync(false);
      },
      waitForSibling: async signal => {
        const live = this.running.get(id), primed = live?.primed;
        if (live && primed) { live.primed = undefined; await abortable(primed, signal); }
      },
    });
  }
  private peersTool(id: string) {
    return { name: 'peers', label: 'List sibling agents',
      description: 'List active subagents with the same parent, their short task labels and working directories. Read their chats with zoom(id), even after they finish. Coordinate through your parent, not by polling.',
      parameters: Type.Object({}), execute: async () => {
        const self = this.history.records.get(id);
        if (!self) return result('No active siblings.');
        const peers = [...this.running.values()].map(live => live.info).filter(run => isSibling(self, run) && isActiveRun(run));
        return result(peers.map(run => `${runLabel(run)} · ${run.state} · ${run.cwd}`).join('\n') || 'No active siblings.');
      },
    };
  }
  private delegationTools(parentId: string, cwd: string, levels: number, maxAgents: number) {
    return [{ name: 'spawn', label: 'Delegate task', description: `Delegate parts of your task. Results arrive automatically after this run; never poll or sleep waiting. models() lists the ids a task's model may name. Maximum depth ${levels} and ${maxAgents} active agents per profile.`,
      parameters: SPAWN,
      execute: async (_id: string, args: Static<typeof HOME_SPAWN>, signal?: AbortSignal) => result(await this.start(args.tasks, cwd, signal, parentId, args.adopt, args.machine)),
    }, { name: 'tell', label: 'Guide child', description: 'Send guidance to one of your direct children. A finished child is resumed with its earlier conversation, and its new report arrives automatically.',
      parameters: Type.Object({ id: Type.String(), message: Type.String() }),
      execute: async (_id: string, args: { id: string; message: string }, signal?: AbortSignal) => result(await this.guide(parentId, args.id, args.message, signal)),
    }] as const;
  }
  /** Lets a child message its parent mid-run, the way tell lets the parent guide it. */
  private parentTool(id: string, connected: boolean) {
    return { name: 'tell_parent', label: 'Message parent agent',
      description: `Send your current parent a question or important finding while you keep working. Its reply can arrive as guidance; continue useful work instead of polling. Your final answer is delivered automatically.`,
      parameters: Type.Object({ message: Type.String() }), execute: async (_id: string, args: { message: string }) => {
        const message = args.message.trim();
        if (!message) throw new Error('Message is empty.');
        const run = this.history.records.get(id);
        const parentId = run?.parentId;
        const text = `${reportHead(run ?? { id })} ${connected ? 'Connected agent message' : 'Message from subagent (still running)'}: ${message}`;
        if (!await this.toParent(parentId, text, id)) throw new Error('Your parent is no longer running.');
        const recipient = parentId ?? run?.homeWindow;
        return result(recipient ? `Message sent to parent ${recipient}.` : 'Message sent to the main agent.');
      },
    };
  }
  private completeSelfWindow(id: string, target?: string) {
    if (target !== undefined && target.trim() !== id) {
      throw new Error(`This connected window (${id}) can only complete itself, not ${target.trim() || 'another window'}. Omit id or pass ${id}.`);
    }
    const queued = this.queueWindowCompletion(id);
    if (!queued) throw new Error(`Connected window ${id} is no longer active.`);
    return queued;
  }
  /** Queues an SDK connected window to hand off normally once its turn succeeds; undefined when `id` is not one. */
  queueWindowCompletion(id: string): string | undefined {
    const live = this.running.get(id);
    if (!live?.info.connected) return undefined;
    if (this.closing) throw new Error('Profile is closing.');
    if (live.info.handoff || !['running', 'waiting', 'paused'].includes(live.info.state)) {
      throw new Error(`${id} is already finishing. Its handoff will arrive on its own.`);
    }
    if (live.info.state === 'paused' && !live.pendingGuidance.length) {
      throw new Error(`${id} is paused after a user interrupt; wait for the user or send a message before completing it.`);
    }
    if (live.completeQueued) return `Window ${id} is already queued to complete once its turn succeeds.`;
    live.completeQueued = true;
    live.wake?.();
    return live.info.state === 'waiting' && !live.session.isStreaming && !live.pendingGuidance.length && !live.pendingReports.length
      ? `Completing connected window ${id} and preparing its handoff for Main.`
      : `Queued completion for connected window ${id}. It will hand off to Main once its turn succeeds.`;
  }
  /** A parent agent's tell to one of its own children. */
  async guide(parentId: string, id: string, message: string, signal?: AbortSignal) {
    if (this.history.records.get(id)?.parentId !== parentId) throw new Error('You can only guide your own children.');
    return this.tell(id, message, 'manager', parentId, signal);
  }
  /** A parent that takes its children's reports: a live run here, or a window in its own Pi while its socket is open. */
  private parentRun(id: string) { return this.running.get(id)?.info ?? (this.windows.has(id) ? this.history.records.get(id) : undefined); }
  /**
   * Opens the way to a window in its own Pi (see serveWindows): its children's reports and main-agent guidance go through `send`,
   * which says false once the window can't take them. `receives`: whether the window handles incoming `message` events (absent on
   * pi-optchat 0.12.2 and earlier). Returns the close.
   */
  connectWindow(id: string, send: (text: string) => boolean, { receives = true, close }: { receives?: boolean; close?: () => void } = {}) {
    const entry = { send, receives, close };
    this.windows.set(id, entry);
    this.changed();
    // Queue on a microtask so `serveWindows` replies to `register` before flushing held reports onto the socket.
    queueMicrotask(() => {
      if (this.windows.get(id) !== entry) return;
      void this.flushWindow(id, entry).catch(error => this.warn(`Could not deliver queued updates to window ${id}: ${String(error)}`));
    });
    return () => { if (this.windows.get(id) === entry) { this.windows.delete(id); this.changed(); } };
  }
  private isSuspendedPersistent(run: RunInfo) {
    return !!run.window?.persistent && !run.window.completing && !this.completingWindows.has(run.id) && !run.handoff && isActiveRun(run);
  }
  shouldSuspendRemote(id: string) {
    const run = this.history.records.get(id);
    return !!run && this.isSuspendedPersistent(run);
  }
  /** /complete stops taking messages before the handoff turn, which can take minutes. */
  markCompleting(id: string) {
    if (this.windows.delete(id)) this.changed();
    this.completingWindows.add(id);
    const run = this.history.records.get(id);
    if (run?.window && !run.window.completing) {
      run.window = { ...run.window, completing: true };
      this.save(run);
    }
    this.inheritChildren(id);
  }
  /** Terminal windows stop ordinary local work they started. Desktop tasks, work handed over by Main, remote children
   * and all RPC window children outlive the session and transfer to Main. */
  private inheritChildren(id: string) {
    const owner = this.history.records.get(id);
    if (!owner?.connected) return;
    for (const child of this.history.records.values()) {
      if (child.parentId !== id || !survivesWindow(child) || !owner.window && !child.computer && !child.machine && !child.returnToMain) continue;
      this.returnToMain(child, id);
    }
  }
  private returnToMain(child: RunInfo, id: string, rollback = this.remote?.adopting(child.id, id)) {
    delete child.returnToMain;
    delete child.parentId;
    delete child.cutOffNotified;
    if (!rollback) child.inheritedFrom = id;
    if (child.machine) child.pendingRelease = id;
    this.save(child);
    if (child.machine) this.remote?.release(child.machine, child.id, id, rollback);
    this.live(child.id)?.batch?.journal(this.options.hold);
  }
  private drainQueuedReports(run: RunInfo, send: (text: string) => boolean) {
    const queue = run.queuedReports;
    if (!queue?.length) return true;
    // Batch held reports into one frame per bounded chunk so reconnect delivers them FIFO in a single turn across OSes.
    const limit = 256_000;
    let sent = 0;
    while (sent < queue.length) {
      let end = sent + 1, size = queue[sent].text.length;
      while (end < queue.length && size + 2 + queue[end].text.length <= limit) {
        size += 2 + queue[end].text.length;
        end++;
      }
      if (!send(queue.slice(sent, end).map(r => r.text).join('\n\n'))) break;
      sent = end;
    }
    if (sent > 0) {
      queue.splice(0, sent);
      if (!queue.length) delete run.queuedReports;
      this.save(run);
    }
    return !run.queuedReports?.length;
  }
  private async flushWindow(id: string, entry: { send: (text: string) => boolean }) {
    const run = this.history.records.get(id);
    if (!run || this.windows.get(id) !== entry) return;
    this.drainQueuedReports(run, text => this.windows.get(id) === entry && entry.send(text));
    if (this.windows.get(id) === entry) await this.cutOffUnder(id);
  }
  /** A window that survived the owner restart can still resume its own cut-off children. */
  private async cutOffUnder(id: string) {
    const cut = [...this.history.records.values()].filter(run => run.parentId === id && run.cutOff && !run.cutOffNotified);
    if (!cut.length) return;
    const ids = cut.filter(run => !run.computer).map(run => run.id).join(', ');
    const notice = ids && `Pi restarted while your subagents ${ids} were working, so they stopped. tell resumes one where it left off if you still need its result.`;
    const text = [notice, ...cut.filter(run => run.computer).map(run => desktopInterrupted(run.id))].filter(Boolean).join('\n');
    const window = this.history.records.get(id);
    if (window && placement(window) === 'window' && this.windows.get(id)?.send(text)) {
      for (const run of cut) { run.cutOffNotified = true; this.save(run); }
    }
  }
  /** A report or message for a window in its own Pi: to it while it is open, queued while persistent & suspended, else to the main chat, saying whose it was. */
  private async toWindow(id: string, text: string, count?: number, eventId?: string) {
    const window = this.history.records.get(id);
    if (window && placement(window) === 'window') {
      const target = this.windows.get(id);
      if (target && this.drainQueuedReports(window, target.send) && target.send(text)) return;
      if (this.isSuspendedPersistent(window)) {
        if (eventId && window.queuedReports?.some(r => r.id === eventId)) return;
        (window.queuedReports ??= []).push({ text, ...(eventId ? { id: eventId } : {}) });
        this.save(window);
        return;
      }
    }
    await this.report(`${text}\n\n(For connected window ${id}, which has ended, so it reaches you instead.)`, { count, ...(eventId && { id: eventId }) });
  }
  /** A mid-run message to a child's parent: false if that parent is no longer running. */
  private async toParent(parentId: string | undefined, text: string, id?: string) {
    if (!parentId) {
      if (id) text += originNote(this.history.records.get(id));
      if (id && this.options.rootReport) this.options.rootReport(id, { text });
      else await this.report(text);
      return true;
    }
    if (this.history.records.get(parentId)?.window) { await this.toWindow(parentId, text); return true; }
    const parent = this.running.get(parentId);
    if (!parent || !['running', 'waiting', 'paused'].includes(parent.info.state)) return false;
    if (parent.info.state === 'running' && parent.session.isStreaming) await this.steer(parent, text, 'extension');
    else { parent.pendingReports.push(text); parent.wake?.(); } // A paused parent keeps it until the user resumes it.
    this.changed();
    return true;
  }
  private async shutdown(session: AgentSession) {
    try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
    catch (error) { this.warn(`Subagent cleanup failed: ${String(error)}`); }
  }
  private dispose(session: AgentSession) {
    try { session.dispose(); } catch (error) { this.warn(`Subagent cleanup failed: ${String(error)}`); }
  }
  private directChildren(id: string) { return [...this.running.values()].filter(c => c.info.parentId === id); }
  /**
   * Sends a prompt to a run whose session may already be streaming from an extension callback (e.g. a background
   * tool result with `triggerTurn: true`). Passing `streamingBehavior: 'steer'` lets Pi queue it into the active run
   * instead of throwing, and we wait for idle so queueing is never mistaken for completion.
   *
   * When `session.isStreaming` is already true (and the message isn't an extension command, which `steer()` rejects),
   * we queue via `steer()` so `live.steering` only serializes actual steering writes — never blocking concurrent
   * `tell()` / `say` calls behind `before_agent_start` or pre-run compaction. If the callback finishes before `steer()`
   * runs, we fall through to `session.prompt()` instead of stranding the message in an idle session's steering queue.
   */
  private async prompt(live: LiveRun, text: string, guidance?: Guidance, source?: InputSource) {
    const { session } = live;
    const isCommand = source !== 'extension' && text.startsWith('/') && !!session.extensionRunner.getCommand(text.slice(1).split(' ', 1)[0]);
    if (session.isStreaming && !isCommand) {
      let sent: string | undefined, outcome: 'queued' | 'handled' | undefined;
      const attempt = live.steering.then(async () => {
        if (!session.isStreaming || live.info.state === 'stopping' || live.interruption) return;
        outcome = await session.steer(text, undefined, source ? { source } : undefined);
        if (outcome === 'queued') sent = session.getSteeringMessages().at(-1);
      });
      live.steering = attempt.catch(() => undefined);
      await attempt;
      if (outcome === 'handled') return;
      if (outcome === 'queued') {
        if (guidance && sent !== undefined && sent !== guidance.text) guidance.sent = sent;
        await session.waitForIdle();
        // If the callback ended during steer()'s async input hooks, the message can sit orphaned in the idle queue;
        // pull it back out and start a fresh prompt so it is never silently dropped.
        const queuedText = sent ?? text;
        const steering = session.getSteeringMessages();
        const at = steering.indexOf(queuedText);
        if (at >= 0 && !session.isStreaming && !live.interruption && live.info.state !== 'stopping') {
          const rest = session.clearQueue().steering.filter((_, i) => i !== at);
          if (rest.length) await this.requeue(live, rest);
          live.prompting = guidance;
          try { await session.prompt(queuedText, { expandPromptTemplates: false, streamingBehavior: 'steer', source: 'extension' }); }
          finally { live.prompting = undefined; }
          await session.waitForIdle();
        }
        return;
      }
      if (live.info.state === 'stopping' || live.interruption) return;
    }
    if (!isCommand) live.prompting = guidance;
    try {
      await session.prompt(text, { streamingBehavior: 'steer', ...(source ? { source } : {}), ...(source === 'extension' ? { expandPromptTemplates: false } : {}) });
      // If a callback started streaming while prompt() awaited async input hooks, Pi queued it instead of starting a
      // run; capture any expanded text before clearing live.prompting so an earlier queued message cannot claim it.
      if (live.prompting && session.isStreaming) {
        const sent = session.getSteeringMessages().at(-1);
        if (sent !== undefined && sent !== live.prompting.text) live.prompting.sent = sent;
      }
    } finally {
      live.prompting = undefined;
    }
    await session.waitForIdle();
  }
  private async execute(live: LiveRun, prompt: string) {
    const { session, info } = live;
    try {
      if (info.connected) await this.report(formatWindowOpened({ agent: info.id, by: 'user', cwd: info.cwd, task: info.task, external: false }), { quiet: true });
      // A stop that lands before the first prompt has no turn to abort, so it is honoured here.
      const state: RunState = info.state; // a local, so the loop below still sees later state changes
      if (this.closing || info.handoff || state === 'stopping') throw new Error('Stopped before its first request.');
      await this.prompt(live, prompt, live.prompting);
      while (info.state !== 'stopping') {
        if (live.interruption) {
          live.completeQueued = false;
          // Wait for the abort started by interrupt() and any in-flight steer() to settle before clearing queues or
          // prompting, so a callback run active while `waiting` cannot swallow the post-interrupt prompt into the
          // dying turn and a late steer cannot re-enqueue a duplicate after clearQueue().
          await session.waitForIdle();
          await live.steering;
          // A message Pi took during the abort (a rebuild of its queue can still be landing) went into a request the abort
          // cancelled, so it got no reply: it goes in this prompt too. Only a stop's undelivered ones stay out.
          const guidance = live.interruption.filter(g => g.state !== 'undelivered');
          // Read Pi's queue only once a rebuild has landed, and take the interrupt's messages off it so they arrive once.
          // Until this is done, tell() holds new messages in pendingGuidance, where the turn below or a pause picks them up.
          await live.requeueing;
          const texts = new Set(guidance.map(sentText));
          await this.requeue(live, session.clearQueue().steering.filter(text => !texts.has(text)));
          live.interruption = undefined;
          if (!guidance.length) {
            // Nothing to hand over: the run waits for its next message instead of ending, and whoever waits on its report hears why.
            if (transition(info, 'paused')) {
              this.save(info);
              // In a grouped spawn the note takes the run's place, so its siblings' reports are not held until the user comes back; its later report arrives on its own.
              const note = `${reportHead(info)} Interrupted by the user; it waits for their next message, so no report until then.`;
              if (!info.connected) await (live.batch ? this.deliver(live, note) : this.toParent(info.parentId, note, info.id))
                .catch(error => this.warn(`Could not tell the parent about the interrupt: ${String(error)}`));
            }
            continue;
          }
          if (!transition(info, 'running')) continue; // A stop during the cleanup wins.
          for (const g of guidance) g.state = 'delivered';
          this.save(info);
          await this.prompt(live, interruptedWith(guidance.map(sentText)), undefined, 'extension');
          continue;
        }
        const paused = info.state === 'paused';
        if (paused && !live.pendingGuidance.length) {
          await new Promise<void>(resolve => { live.wake = resolve; }); live.wake = undefined;
          continue;
        }
        const last = session.messages.findLast(m => m.role === 'assistant');
        const failed = last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted');
        if (!paused && !session.isStreaming && failed) live.completeQueued = false;
        // An error ends the turn, not the run: children still at work report to it and it answers them, as the main agent does.
        if (!paused && !session.isStreaming && failed && !live.pendingGuidance.length && !live.pendingReports.length && !this.directChildren(info.id).length) break;
        if (live.pendingGuidance.length) {
          transition(info, 'running'); this.save(info);
          const guidance = live.pendingGuidance.shift()!;
          await this.prompt(live, guidance.text, guidance);
          continue;
        }
        if (live.pendingReports.length) {
          transition(info, 'running'); this.save(info);
          await this.prompt(live, live.pendingReports.splice(0).join('\n\n'), undefined, 'extension');
          continue;
        }
        if (session.isStreaming) { await session.waitForIdle(); continue; }
        if (live.completeQueued && last?.role === 'assistant' && !failed) {
          info.handoff ??= { reason: 'complete' };
          this.save(info);
          break;
        }
        const children = this.directChildren(info.id).flatMap(child => child.completion ? [child.completion] : []);
        if (!children.length && !info.connected) break;
        const wake = new Promise<void>(resolve => { live.wake = resolve; });
        transition(info, 'waiting'); this.save(info);
        await Promise.race([...children, wake]); live.wake = undefined;
      }
      const last = session.messages.findLast(m => m.role === 'assistant');
      transition(info, info.state === 'stopping' || last?.role === 'assistant' && last.stopReason === 'aborted' ? 'stopped'
        : last?.role === 'assistant' && last.stopReason === 'error' ? 'failed' : 'completed');
      const text = session.getLastAssistantText();
      info.report = info.state === 'stopped' && live.stoppedBy ? stoppedReport(live.stoppedBy, text)
        : last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted') ? `Task ${last.stopReason}: ${last.errorMessage ?? 'No details'}` : text || 'Finished without a text report.';
    } catch (error) {
      transition(info, info.state === 'stopping' ? 'stopped' : 'failed');
      info.report = info.state === 'stopped' && live.stoppedBy ? stoppedReport(live.stoppedBy, session.getLastAssistantText()) : `${info.state}: ${String(error)}`;
    } finally {
      if (info.connected) {
        info.handoff ??= { reason: 'failed' };
        this.inheritChildren(info.id);
      }
      const children = this.directChildren(info.id);
      await Promise.allSettled(children.map(child => this.stop(child.info.id, 'parent')));
      await Promise.allSettled(children.flatMap(child => child.completion ? [child.completion] : []));
      info.ended = Date.now();
      for (const g of info.guidance) if (g.state === 'queued') g.state = 'undelivered';
      // A connected run hands off while its session is still open, since the window writes its own handoff. Its session is shut down only here.
      try {
        if (info.connected && info.handoff) {
          // Pi's queue must be empty before the handoff turn, or it would take a cancelled message as new input. Guidance in it is
          // already marked undelivered; the rest (a child's message) joins the reports the window never read.
          await live.requeueing;
          const guidance = new Set(info.guidance.map(sentText));
          const unread = [...live.pendingReports.splice(0), ...session.clearQueue().steering.filter(text => !guidance.has(text))];
          if (unread.length) info.handoff.unread = unread;
          transition(info, info.handoff.reason === 'complete' ? 'completed' : 'interrupted');
          this.save(info);
          await this.deliverHandoff(info, session);
        }
      } finally {
        await this.shutdown(session);
        if (live.adoption) await abortable(live.adoption, this.deferring.signal);
        // A failed dispose must neither keep the slot taken nor drop the report below.
        this.dispose(session); this.running.delete(info.id);
      }
    }
    if (info.cutOff) {
      // Save the interruption. Startup notifies the owner instead of auto-resuming desktop work.
      if (info.state === 'stopped' && transition(info, 'interrupted')) { info.report = CUT_OFF; this.save(info); return; }
      delete info.cutOff; delete info.cutOffNotified; // It finished on its own while Pi was closing.
    }
    // Its cut-off children were named to it when it was resumed; having ended on its own, it no longer will resume them.
    if (!this.closing) for (const run of this.history.descendants(info.id)) if (run.cutOff) { delete run.cutOff; delete run.cutOffNotified; this.save(run); }
    if (info.connected) return; // It handed off above.
    // Said plainly, so the parent does not take the user's choice for a failure and delegate the task again.
    if (this.deleting.has(info.id)) info.report = 'Deleted by the user while it was working. The user dropped this task on purpose: do not redo it or delegate it again unless they ask.';
    if (!info.parentId && this.options.rootReport) info.pendingReport = randomUUID();
    // A metadata failure must not suppress delivery of the actual result.
    try { this.save(info); } catch (error) { this.warn(`Could not save run metadata: ${String(error)}`); }
    await this.deliver(live, finalAnswer(info, this.deleting.has(info.id)));
  }
  /** Final answers wait for a new turn, even when the parent is busy. Only mid-run messages steer it. */
  private queueReports(parentId: string, reports: ChildReport[]) {
    const parent = this.running.get(parentId);
    if (!parent) return;
    // An ending connected parent hands off completed/failed reports, but only names its stopped children.
    if (parent.info.state === 'stopping' || parent.info.state === 'stopped') {
      if (!parent.info.connected) return;
      reports = reports.filter(r => ['completed', 'failed'].includes(this.history.records.get(r.id)?.state ?? ''));
    }
    if (!reports.length) return;
    parent.pendingReports.push(reports.map(r => r.text).join('\n\n'));
    parent.wake?.(); this.changed();
  }
  /** Sends a run's report to its parent; in a grouped spawn, only once every child of the spawn has one. */
  private async deliver(live: LiveRun, answer: string) {
    const { id, parentId } = live.info, batch = live.batch;
    live.batch = undefined; // A pause spends the slot just like a final answer.
    const report = { id, text: answer + originNote(live.info), finished: live.info.state !== 'paused' };
    const eventId = live.info.pendingReport;
    const reports = batch ? batch.collect(report, parentId ? undefined : this.options.hold, eventId) : [report];
    if (reports) await this.dispatch(parentId, reports, batch, eventId);
    if (eventId) this.history.clearPendingReport(live.info);
  }
  /** Return the actual held answer: the same ID may since have resumed and reported independently. */
  private detach(child: RunInfo, owner?: string, nextBatch?: ReportBatch) {
    const live = this.running.get(child.id);
    // A finished or paused worker has spent its slot, but its siblings may still hold its report.
    const batch = live?.batch ?? [...this.running.values()].find(run => run.batch?.held(child.id))?.batch;
    if (live) live.batch = nextBatch;
    if (owner) this.running.get(owner)?.wake?.();
    const held = batch?.held(child.id);
    const reports = batch?.drop(child.id);
    if (reports) {
      const work = this.dispatch(owner, reports, batch).catch(error => this.warn(`Could not flush reports: ${String(error)}`))
        .finally(() => { this.completions.delete(work); this.changed(); });
      this.completions.add(work);
    }
    return held?.finished ? held : undefined;
  }
  private async dispatch(parentId: string | undefined, reports: ChildReport[], batch?: ReportBatch, eventId?: string) {
    if (parentId && !this.history.records.get(parentId)?.window) return this.queueReports(parentId, reports);
    const text = reports.map(r => r.text).join('\n\n'), count = batch ? reports.length : undefined;
    if (!parentId && this.options.rootReport) this.options.rootReport(reports[0].id, { text, count, id: eventId }, batch?.key);
    else if (this.closing) this.memory.log('work', text);
    else try { await (parentId ? this.toWindow(parentId, text, count) : this.report(text, { count })); }
    catch (error) {
      this.memory.log('work', text);
      this.warn(`Subagent report saved but could not wake the parent: ${String(error)}`);
    }
    batch?.delivered();
  }
  private windowSender(id: string) {
    if (this.completingWindows.has(id)) throw new Error(`${id} is finishing. Its handoff will arrive on its own.`);
    const target = this.windows.get(id);
    const offline = `${id} is a connected window in its own Pi process and is not connected right now, so tell can't reach it. Its handoff arrives when it ends.`;
    if (!target) throw new Error(offline);
    if (!target.receives) throw new Error(`${id} runs an older pi-optchat that can't receive tell messages. Update and restart that window to message it.`);
    return (text: string) => { if (!target.send(text)) throw new Error(offline); };
  }
  /** Queue a whole handover as one turn. The write/send must succeed before we detach any reports. */
  private handoverSender(id: string) {
    const live = this.live(id);
    if (!live) {
      const run = this.history.records.get(id);
      if (!run || placement(run) !== 'window') throw new Error(`${id} is no longer open.`);
      return this.windowSender(id);
    }
    if (live.completeQueued || live.info.handoff || !['running', 'waiting', 'paused'].includes(live.info.state)) throw new Error(`${id} is finishing.`);
    return (text: string) => {
      const guidance: Guidance = { text, date: Date.now(), state: 'queued', from: 'manager' };
      live.info.guidance.push(guidance);
      try { this.save(live.info); } catch (error) { live.info.guidance.pop(); throw error; }
      live.pendingGuidance.push(guidance); live.wake?.();
    };
  }
  /** A worker targeting Home returns the notice instead of delivering it locally. */
  commitWindowAdoption(ids: string[], target: WindowDestination) {
    const adoption = this.adoption(ids);
    const { subagentLevels, groupReports } = this.settings;
    try {
      const held: ChildReport[] = [];
      const text = adoption.commit(target, subagentLevels, groupReports, (child, owner, batch) => {
        const report = this.detach(child, owner, batch);
        if (report) held.push(report);
      });
      this.changed();
      return { text, held };
    } finally { adoption.release(); }
  }
  /** Main's tell with adopt: a single owner commits the entire selection. No sessions move between machines. */
  async handover(id: string, message: string, ids: string[]) {
    const window = this.history.records.get(id);
    if (this.closing || this.deleting.has(id) || !window?.connected || window.handoff || !['running', 'waiting', 'paused'].includes(window.state)) {
      throw new Error(`Adopt requires an open connected window, not ${id}.`);
    }
    if (!message.trim()) throw new Error('Message is empty.');
    const locations = new Set(ids.map(child => {
      const run = this.history.records.get(child);
      if (!run) throw new Error(`No subagent ${child}.`);
      return run.machine;
    }));
    if (window.machine) locations.add(window.machine);
    if (locations.size > 1) throw new Error('Adopt requires agents on one machine. A remote window can only take agents on its own machine.');
    const [machine] = locations;
    if (machine && !this.remote) throw new Error(`${machine} is offline.`);
    if (window.machine && this.remote) {
      return this.remote.call(window.machine, { action: 'adopt', ids, window: id, message, context: await this.remoteContext() });
    }
    const text = (notice: string) => `[Main agent guidance]\n${message.trim()}\n\n${notice}`;
    const send = this.handoverSender(id);
    if (machine && this.remote) {
      const { text: notice, held } = await this.remote.request(machine, { action: 'adopt', ids, homeWindow: id, context: await this.remoteContext() });
      try { this.handoverSender(id)(text(notice)); }
      catch (error) {
        // The window closed while the worker committed. Return even finished runs to Main so they can be resumed.
        for (const child of ids) {
          const run = this.history.records.get(child);
          if (run?.parentId === id) this.returnToMain(run, id, true);
        }
        // Only the results removed from a still-open group are owed to Main.
        if (held?.length) await this.dispatch(undefined, held);
        throw new Error(`Could not notify ${id}; handed-over agents returned to Main. ${String(error)}`);
      }
    } else this.commitWindowAdoption(ids, { parentId: id, notify: notice => send(text(notice)) });
    return `Handed ${ids.join(', ')} to connected window ${id}.`;
  }
  /** `caller` is the agent sending a manager message: undefined for the main agent, else the parent subagent's ID. */
  async tell(id: string, message: string, source: 'manager' | 'user' = 'manager', caller?: string, signal?: AbortSignal) {
    if (this.deleting.has(id)) throw new Error(`${id} is being deleted by the user.`);
    const live = this.running.get(id), run = this.history.records.get(id);
    if (run?.machine && this.remote) {
      if (caller && caller !== run.parentId) throw new Error('You can only guide your own children.');
      if (!isActiveRun(run) && caller !== run.parentId) throw new Error(`Only its parent can resume ${id}.`);
      return this.remote.call(run.machine, { action: 'tell', id, message, source, context: await this.remoteContext() }, signal);
    }
    if (run) requireLocal(run);
    if (!live && run && placement(run) === 'window') {
      const trimmed = message.trim();
      if (!trimmed) throw new Error('Message is empty.');
      this.windowSender(id)(source === 'manager' ? `[Main agent guidance]\n${trimmed}` : trimmed);
      return 'Message sent to the connected window.';
    }
    if (live?.info.computer) this.checkComputer();
    if (!live && source === 'manager' && run) return this.track(this.resume(id, message, { caller, signal }));
    if (live && !['running', 'waiting', 'paused'].includes(live.info.state)) throw new Error(`${id} is finishing. Its report will arrive on its own${live.info.connected || source === 'user' ? '' : '; tell it again after that to resume it'}.`);
    if (!live) throw new Error(`No running subagent ${id}.`);
    const text = live.info.connected && source === 'manager' ? `[Main agent guidance]\n${message.trim()}` : message.trim(); if (!message.trim()) throw new Error('Message is empty.');
    if (source === 'user') {
      live.completeQueued = false;
      this.memory.log('user', `Direct guidance to subagent [${id}]: ${text}`);
    }
    const guidance: Guidance = { text, date: Date.now(), state: 'queued', from: source };
    live.info.guidance.push(guidance); this.save(live.info);
    try {
      await live.requeueing; // Keeps the queue in the order messages were sent.
      if (live.info.state === 'running' && live.session.isStreaming && !live.interruption) {
        const sent = await this.steer(live, text);
        if (sent !== undefined && sent !== text) { guidance.sent = sent; this.save(live.info); }
      } else { live.pendingGuidance.push(guidance); live.wake?.(); } // Waiting, paused or being interrupted: this message starts its next turn.
    }
    catch (error) { guidance.state = 'undelivered'; this.save(live.info); throw error; }
    if (guidance.state === 'undelivered') throw new Error(`${id} finished before it read the message. Tell it again to resume it.`);
    return 'Message queued for the next tool boundary.';
  }
  /** The user's message to a finished subagent from another app (pi-optchat/files' attachAgent): it resumes as a tell from the main agent would, but the message is the user's. */
  resumeByUser(id: string, message: string, signal?: AbortSignal) { return this.track(this.resume(id, message, { from: 'user', signal })); }
  /**
   * The user's Ctrl+C, never destructive: aborts the current step. With guidance queued, the run continues at once with it;
   * with none, it pauses until the next message (from the user or a tell). Only stop() ends a run.
   */
  async interrupt(id: string, reply: 'started' | 'settled' = 'settled'): Promise<'continued' | 'paused'> {
    const run = this.history.records.get(id);
    if (run?.machine && this.remote) {
      const result = await this.remote.call(run.machine, { action: 'interrupt', id });
      if (result !== 'continued' && result !== 'paused') throw new Error(`Unexpected interrupt result from ${run.machine}.`);
      return result;
    }
    if (run) requireLocal(run);
    const live = this.running.get(id);
    if (live?.info.state === 'paused') return 'paused';
    if (!live || !['running', 'waiting'].includes(live.info.state)) throw new Error(`No running subagent ${id}.`);
    const guidance = live.info.guidance.filter(g => g.state === 'queued');
    // Nothing yields before the abort starts, so the run cannot finish in between and drop the messages.
    // They leave pendingGuidance and Pi's steering queue here, and execute() sends them in one prompt. Pi's queue must be empty
    // before the abort: after an aborted tool call Pi hands it to a request the abort cancels.
    live.pendingGuidance = live.pendingGuidance.filter(g => !guidance.includes(g));
    const texts = new Set(guidance.map(sentText));
    // The rest of the queue (a child's tell_parent message) follows the interrupt's prompt, as reports to a paused run do.
    live.pendingReports.push(...live.session.clearQueue().steering.filter(text => !texts.has(text)));
    live.interruption = guidance;
    live.wake?.();
    const abort = live.session.abort();
    if (reply === 'started') void this.track(abort).catch(error => this.warn(`Could not finish interrupting ${id}: ${String(error)}`));
    else await abort;
    return guidance.length ? 'continued' : 'paused';
  }
  /** Takes the user's newest undelivered message back off the queue, to edit it; undefined when there is none left to take. */
  withdraw(id: string) {
    const live = this.running.get(id);
    const text = live?.info.guidance.findLast(g => g.state === 'queued' && g.from === 'user')?.text;
    if (!live || text === undefined || live.requeueing || live.interruption) return undefined;
    // The queue holds only texts, so of equal ones the last is taken back, record and queue entry alike.
    const guidance = live.info.guidance.findLast(g => g.state === 'queued' && g.text === text)!;
    const pending = live.pendingGuidance.indexOf(guidance);
    if (pending >= 0) live.pendingGuidance.splice(pending, 1);
    else {
      const steering = live.session.getSteeringMessages();
      const at = steering.lastIndexOf(sentText(guidance));
      if (at < 0) return undefined; // Already on its way to the agent.
      // Pi cannot drop a single queued message: clear the queue and steer the rest back in order.
      void this.requeue(live, live.session.clearQueue().steering.filter((_, i) => i !== at));
    }
    live.info.guidance.splice(live.info.guidance.indexOf(guidance), 1); this.save(live.info);
    return guidance.text;
  }
  /** Pi's steer(), returning what Pi queued, which may differ from `text` (a /skill: line becomes the skill): that is what the agent receives. */
  private steer(live: LiveRun, text: string, source?: InputSource) {
    // One at a time, so the newest entry in Pi's queue is this one's.
    const sent = live.steering.then(async () => await live.session.steer(text, undefined, source ? { source } : undefined) === 'queued' ? live.session.getSteeringMessages().at(-1) : undefined);
    live.steering = sent.catch(() => undefined);
    return sent;
  }
  private requeue(live: LiveRun, texts: string[]) {
    const work: Promise<void> = (async () => {
      // Queue items taken from `clearQueue()` are already expanded, so pass `source: 'extension'` to skip re-expanding them.
      try { for (const text of texts) await this.steer(live, text, 'extension'); }
      catch (error) { this.warn(`Could not requeue a message for ${live.info.id}: ${String(error)}`); }
    })().finally(() => { if (live.requeueing === work) live.requeueing = undefined; });
    live.requeueing = work;
    return work;
  }
  /** Reopens a finished child from its saved transcript, same ID, parent and model, and gives it a new message. */
  private async resume(id: string, message: string, { caller, from = 'manager', signal }: { caller?: string; from?: Guidance['from']; signal?: AbortSignal } = {}) {
    if (this.deleting.has(id)) throw new Error(`${id} is being deleted by the user.`);
    const run = this.history.records.get(id), text = message.trim();
    if (!run) throw new Error(`No subagent ${id}.`);
    if (!text) throw new Error('Message is empty.');
    if (run.machine && this.remote && from === 'user') {
      if (run.parentId) throw new Error(`Only ${id}'s parent ${run.parentId} can resume it.`);
      return this.remote.call(run.machine, { action: 'resume', id, message, context: await this.remoteContext() }, signal);
    }
    requireLocal(run);
    if (run.computer) signal = this.desktopStartup(signal);
    if (run.connected) throw new Error(`${id} was a connected conversation with the user. It has ended and its handoff was delivered, so it cannot be resumed. Spawn a new subagent instead.`);
    if (!['completed', 'failed', 'stopped', 'interrupted'].includes(run.state) || this.resuming.has(id)) throw new Error(`${id} is still finishing. Its report will arrive on its own.`);
    if (run.parentId !== caller) {
      if (!run.parentId) throw new Error(`Only the main agent can resume ${id}.`);
      const parent = this.parentRun(run.parentId), window = this.history.records.get(run.parentId)?.connected;
      throw new Error(parent && ['running', 'waiting', 'paused'].includes(parent.state) ? `Only ${id}'s parent ${run.parentId} can resume it.${window ? '' : ` Ask ${run.parentId} with tell.`}`
        : window ? `Only ${id}'s parent, connected window ${run.parentId}, could resume it, and that window has ended. Spawn a new subagent instead.`
        : `Only ${id}'s parent ${run.parentId} can resume it, and that parent is no longer running. Resume ${run.parentId} instead, or spawn a new subagent.`);
    }
    if (this.closing) throw new Error('Profile is closing.');
    if (this.full(1)) throw new Error(`Profile limit: at most ${this.settings.maxAgents} active agents, including parents and descendants. ${id} can be resumed when one finishes.`);
    const manager = savedSession(run);
    if (!manager?.getEntries().some(e => e.type === 'message')) throw new Error(`The saved transcript of ${id} is missing or unreadable, so it cannot be resumed. Spawn a fresh subagent and give it the context it needs.`);
    if (!existsSync(run.cwd) || !statSync(run.cwd).isDirectory()) throw new Error(`${id}'s directory ${run.cwd} no longer exists, so it cannot be resumed. Spawn a fresh subagent instead.`);
    const model = this.find(run.model);
    if (!model) throw new Error(`${id}'s model ${run.model} is not available, so it cannot be resumed. Spawn a fresh subagent instead.`);
    this.launching++; this.resuming.add(id);
    let reserved = true;
    try {
      // No thinking level: the session restores the one it ran with.
      const session = await this.open({ id, directory: run.cwd, depth: run.depth, connected: false, computer: run.computer, signal, model, sessionManager: manager });
      // stop() cannot see this child until it is registered, so a parent stopped meanwhile must cancel it here.
      const parent = run.parentId ? this.parentRun(run.parentId) : undefined;
      if (signal?.aborted || this.closing || run.parentId && (!parent || !['running', 'waiting', 'paused'].includes(parent.state))) {
        await this.shutdown(session); this.dispose(session);
        signal?.throwIfAborted();
        throw new Error('Parent or profile is stopping.');
      }
      // The finished record stays untouched (and resumable) unless the new one is saved.
      const { ended: _ended, cutOff: _cutOff, cutOffNotified: _cutOffNotified, pausedOnClose: _pausedOnClose, ...rest } = run;
      const cut = [...this.history.records.values()].filter(r => r.parentId === id && r.cutOff);
      const prompt = [cutOffChildren(text, cut.filter(r => !r.computer).map(r => r.id)),
        ...cut.filter(r => r.computer).map(r => desktopInterrupted(r.id))].join('\n\n');
      const guidance: Guidance = { text: prompt, date: Date.now(), state: 'queued', from };
      const info: RunInfo = { ...rest, state: 'running', started: Date.now(), parentSession: this.options.parentSession ?? run.parentSession, guidance: [...run.guidance, guidance] };
      try {
        if (from === 'user') this.memory.log('user', `Direct guidance to subagent [${id}]: ${text}`);
        this.save(info);
      } catch (error) { this.history.records.set(id, run); await this.shutdown(session); this.dispose(session); throw error; }
      // The prompt is this guidance even when Pi expands it (a skill), so it is marked read and keeps its sender.
      const live: LiveRun = { session, info, updated: Date.now(), tools: new Map(), pendingReports: [], pendingGuidance: [], steering: Promise.resolve(), prompting: guidance };
      this.running.set(id, live);
      this.launching--; reserved = false;
      session.subscribe(event => this.observe(live, event));
      const work = this.execute(live, prompt).catch(error => this.warn(`Subagent completion failed: ${String(error)}`))
        .finally(() => { this.completions.delete(work); this.changed(); });
      this.completions.add(work);
      live.completion = work;
    } finally { if (reserved) this.launching--; this.resuming.delete(id); }
    this.changed();
    return `${id} had finished, so I resumed it with its earlier conversation. Its new report will come back on its own.`;
  }
  /**
   * Resumes the main agent's subagents that the last Pi close or crash cut off, then tells the main agent once.
   * Cut-off children of a cut-off parent wait for it: resuming it names them, and its `tell` resumes them.
   */
  async resumeCutOff() {
    const cut = [...this.history.records.values()].filter(run => run.cutOff && placement(run) === 'here').sort((a, b) => a.depth - b.depth || a.started - b.started).map(run => run.id);
    const resumed: string[] = [], lines: string[] = [], orphans: string[] = [];
    // Always the current record: a `tell` during startup may have resumed the run and replaced it meanwhile.
    const current = (id: string) => { const run = this.history.records.get(id); return run?.cutOff ? run : undefined; };
    const drop = (run: RunInfo) => { delete run.cutOff; delete run.cutOffNotified; this.save(run); };
    for (const id of cut) {
      const run = current(id);
      if (!run) continue;
      // A window in its own Pi still open hears of it when it registers again.
      const window = run.parentId ? this.history.records.get(run.parentId) : undefined;
      if (window && placement(window) === 'window') continue;
      if (run.parentId) {
        // Its parent was not cut off (it was paused, say) or could not be resumed: nobody else will mention it.
        if (!this.history.records.get(run.parentId)?.cutOff && !this.running.has(run.parentId)) {
          if (run.computer) lines.push(`Desktop task ${id} was cut off. Only its parent ${run.parentId} can resume it explicitly with tell.`);
          else orphans.push(`${run.id} (under ${run.parentId})`);
          drop(run);
        }
        continue;
      }
      if (run.computer) { lines.push(desktopInterrupted(id)); drop(run); continue; }
      try { await this.track(this.resume(id, RESTARTED)); resumed.push(id); }
      catch (error) {
        const still = current(id);
        if (!still || this.resuming.has(id)) continue; // Resumed by someone else meanwhile, or being resumed now.
        lines.push(`Could not resume ${id}: ${error instanceof Error ? error.message : String(error)}`); drop(still);
      }
    }
    if (orphans.length) lines.push(`Also cut off, but not resumed because their parent agent is not running: ${orphans.join(', ')}.`);
    if (!resumed.length && !lines.length) return;
    await this.report([`Pi restarted while subagents were working.${resumed.length ? ` Resumed ${resumed.join(', ')} from where ${resumed.length > 1 ? 'they' : 'it'} left off; ${this.settings.groupReports
      ? 'grouped reports do not survive a restart, so each one reports on its own.' : 'reports arrive as usual.'}` : ''}`, ...lines].join('\n'));
  }
  async finish(id: string, reason: FinishReason) {
    const live = this.running.get(id);
    if (live?.info.connected) {
      live.info.handoff ??= { reason }; this.save(live.info);
      await this.stop(id);
      await live.completion;
    }
    return this.history.records.get(id)?.handoff;
  }
  /**
   * Registers a connected window whose agent runs in its own Pi process, or takes back one an earlier owner registered
   * (see `RunInfo.window`). Its agent loop, tools and transcript stay there; this process keeps its record and delivers its handoff.
   */
  private registerWindow(window: RemoteWindow) {
    const { id, task, cwd, model, thinking, title, pid, session, after, completing, persistent } = window, known = this.history.records.get(id);
    if (known && (placement(known) !== 'window' || (known.window?.completing || this.completingWindows.has(id)) && !completing)) {
      throw new Error(`${id} is already ${known.handoff || known.window?.completing || this.completingWindows.has(id) ? 'ending or ended' : 'a run'} in this profile`);
    }
    const where = { pid, session, after, ...(persistent ? { persistent: true } : {}), ...(completing ? { completing: true } : {}) };
    this.save(known ? { ...known, cwd, model, thinking, window: where } : { id, task, cwd, model, thinking, ...(title ? { title } : {}), parentSession: this.options.parentSession ?? '',
      depth: 1, started: Date.now(), state: 'running', guidance: [], connected: true, window: where });
    if (completing) this.markCompleting(id);
    return !known;
  }
  private announceWindow(window: RemoteWindow) {
    const { id, cwd, task } = window;
    const opening = parseSkillBlocks(task)?.body ?? task;
    const byAgent = AGENT_OPENED_WINDOW.test(opening);
    return this.report(formatWindowOpened({
      agent: id, by: byAgent ? 'agent' : 'user', cwd, task: byAgent ? opening : task, external: true,
    }), { quiet: true });
  }
  async adopt(window: RemoteWindow, { announce = true } = {}) {
    if (this.registerWindow(window) && announce) await this.announceWindow(window);
  }
  private prepareRemoteEnd(run: RunInfo, reason: FinishReason, written?: RemoteHandoff) {
    const held = run.queuedReports?.map(r => r.text) ?? [];
    delete run.queuedReports;
    const unread = [...held, ...(written?.unread ?? [])];
    run.handoff = { reason, ...(unread.length ? { unread } : {}) }; run.ended = Date.now();
    if (written?.undelivered?.length) {
      const now = Date.now();
      run.guidance.push(...written.undelivered.map(text => ({ text, date: now, state: 'undelivered' as const, from: 'manager' as const })));
    }
    transition(run, reason === 'complete' ? 'completed' : 'interrupted');
    this.save(run);
    this.inheritChildren(run.id);
  }
  /** Explicitly ends a connected RPC window (live or suspended), committing its interrupted ending and transcript copy
   * immediately and returning the background handoff delivery promise (undefined when already ended or never registered). */
  endWindow(id: string): Promise<void> | undefined {
    let run = this.history.records.get(id);
    if (run) requireLocal(run);
    const queued = queuedWindows(this.profileDirectory).find(w => w.id === id);
    if (!run) {
      if (!queued) return undefined;
      this.registerWindow(queued);
      run = this.history.records.get(id);
      if (!run) return undefined;
    }
    if (!run.window) throw new Error(`${id} is not a connected window.`);
    if (run.handoff || !isActiveRun(run)) return undefined;
    // A live /complete owns the ending. Its socket close still interrupts it if the writer dies.
    if (this.completingWindows.has(id) && !queued?.reason) return undefined;
    this.completingWindows.delete(id);
    const open = this.windows.get(id);
    this.windows.delete(id);
    open?.close?.();
    const reason = queued?.reason ?? 'disconnected';
    this.prepareRemoteEnd(run, reason, queued);
    this.keepTranscript(run);
    unqueueWindow(this.profileDirectory, id);
    const work = this.deliverHandoff(run, undefined, queued?.text)
      .catch(error => this.warn(`Could not deliver handoff for window ${id}: ${String(error)}`))
      .finally(() => { this.completions.delete(work); this.changed(); });
    this.completions.add(work);
    return work;
  }
  /** A window in its own process has ended. `written`: the handoff it wrote itself (/complete), plus any guidance/reports it never read; without text the compactor writes it from the window's transcript. */
  async endRemote(id: string, reason: FinishReason, written?: RemoteHandoff) {
    this.completingWindows.delete(id);
    const run = this.history.records.get(id);
    if (!run?.window || run.handoff) return;
    this.prepareRemoteEnd(run, reason, written);
    const work = this.deliverHandoff(run, undefined, written?.text);
    this.completions.add(work);
    try { await work; } finally { this.completions.delete(work); this.changed(); }
  }
  recoverWorkerReports() {
    // The outbox has already released partial batches. A finish not yet in it reports independently.
    if (this.options.rootReport) for (const run of this.history.records.values()) {
      if (!run.pendingReport) continue;
      this.options.rootReport(run.id, { text: finalAnswer(run) + originNote(run), id: run.pendingReport });
      this.history.clearPendingReport(run);
    }
  }
  async recoverHandoffs() {
    // Windows that found no owner queued themselves; one still running without a reason is left for later.
    // Register and transfer synchronously, before startup's concurrent resumeCutOff() scans for roots.
    const pending: { id: string; run: RunInfo; written: RemoteHandoff }[] = [];
    const suspendedNew: RemoteWindow[] = [];
    for (const window of queuedWindows(this.profileDirectory)) {
      if (!window.reason && alive(window.pid)) continue;
      const known = this.history.records.get(window.id);
      if (known && placement(known) === 'machine') continue;
      // A persistent window that closed or crashed without `/complete` or an explicit end is suspended, not ended.
      if (window.persistent && !window.reason && !window.completing) {
        try {
          if (!known) { this.registerWindow(window); suspendedNew.push(window); }
          unqueueWindow(this.profileDirectory, window.id);
        } catch (error) { this.warn(`Could not recover suspended window ${window.id}: ${String(error)}`); }
        continue;
      }
      const { reason = 'disconnected' } = window;
      try {
        if (!known || known.window && !known.handoff?.delivered) {
          if (!known || isActiveRun(known)) this.registerWindow(window);
          const run = this.history.records.get(window.id);
          if (run?.window) {
            // A lost /complete reply queues the same ending. Keep its saved text and guidance (and
            // thus its receipt), but let the window's own ending replace a restart's `owner-stopped`.
            if (run.handoff?.reason === reason) this.inheritChildren(run.id);
            else this.prepareRemoteEnd(run, reason, window);
            pending.push({ id: window.id, run, written: window });
          } else unqueueWindow(this.profileDirectory, window.id);
        } else unqueueWindow(this.profileDirectory, window.id);
      } catch (error) { this.warn(`Could not take the handoff of window ${window.id}: ${String(error)}`); }
    }
    const pendingIds = new Set(pending.map(item => item.id));
    // A window in its own process that is still active is still running there.
    const eligible = [...this.history.records.values()].filter(run => run.connected && !this.running.has(run.id) && !run.handoff?.delivered && placement(run) === 'here' && !pendingIds.has(run.id));
    for (const run of eligible) {
      this.inheritChildren(run.id);
      run.handoff ??= { reason: 'owner-stopped' };
      transition(run, run.handoff.reason === 'complete' ? 'completed' : 'interrupted'); this.save(run);
    }
    const recovery = (async () => {
      for (const window of suspendedNew) {
        try { await this.announceWindow(window); }
        catch (error) { this.warn(`Could not announce suspended window ${window.id}: ${String(error)}`); }
      }
      for (const { id, run, written } of pending) {
        try {
          await this.deliverHandoff(run, undefined, written.text);
          if (run.handoff?.delivered) unqueueWindow(this.profileDirectory, id);
        } catch (error) { this.warn(`Could not take the handoff of window ${id}: ${String(error)}`); }
      }
      for (const run of eligible) await this.deliverHandoff(run);
    })();
    this.completions.add(recovery);
    try { await recovery; } finally { this.completions.delete(recovery); this.changed(); }
  }
  /** `live`: the run's still open session; without it, the window's session is reopened from its file. */
  private async deliverHandoff(run: RunInfo, live?: AgentSession, written?: string) {
    const handoff = run.handoff;
    if (!handoff || handoff.delivered) return;
    if (!handoff.text) {
      const deferred = this.deferring.signal;
      if (!written && deferred.aborted) return;
      // Written by the window itself, else by the compactor from every transcript (read after the window's try, which may have
      // checked things), else a labelled stub. A window in its own process wrote its handoff there, or it ended without one.
      let summary = written !== undefined ? withUndelivered(run, written) : undefined;
      if (run.window) this.keepTranscript(run);
      else try { summary = await this.writtenByWindow(run, live, deferred); }
      catch (error) {
        if (deferred.aborted) return;
        this.warn(`${run.id} could not write its own handoff, so the compactor writes it: ${error instanceof Error ? error.message : String(error)}`);
      }
      const inherited = [...this.history.records.values()].filter(child => child.inheritedFrom === run.id);
      const records = [run, ...this.history.descendants(run.id), ...inherited.flatMap(child => [child, ...this.history.descendants(child.id)])];
      let evidence: HandoffEvidence[] = records.map(record => ({ run: record, messages: [] }));
      if (summary === undefined) {
        evidence = records.map((record): HandoffEvidence => {
          try { return { run: record, messages: this.retained(record.id) }; }
          catch (error) { return { run: record, messages: [], transcriptError: String(error) }; }
        });
        try {
          if (!this.options.summarizeHandoff) throw new Error('No handoff summarizer configured');
          summary = await this.options.summarizeHandoff(run, evidence[0].messages, evidence.slice(1), deferred);
        } catch (error) {
          if (deferred.aborted) return;
          summary = withUndelivered(run, `Automatic summary unavailable: ${String(error)}\nInitial request: ${run.task}\nLast recorded result: ${run.report ?? 'No final answer recorded.'}\nRead the saved transcript or run metadata for the full work and user corrections.`);
        }
      }
      if (inherited.length) {
        const labels = inherited.map(child => {
          const status = child.cutOff ? 'cut off; tell resumes it' : child.pausedOnClose ? 'paused; tell resumes it' : child.state;
          return `${child.id} (${status})`;
        });
        summary += `\nTransferred to Main (do not duplicate): ${labels.join(', ')}.`;
      }
      const source = evidence.map(({ run: record, transcriptError }) => {
        const location = this.options.rootReport || record.machine ? fullChat(record.id)
          : record.sessionFile && existsSync(record.sessionFile) ? `Full transcript: ${record.sessionFile}`
          : `No transcript available. Run metadata: ${join(this.profileDirectory, 'runs', `${record.id}.optchat.json`)}`;
        return `[${record.id}] ${record.state}${record.parentId ? ` · parent ${record.parentId}` : ''}\n${location}${transcriptError ? `\nTranscript read failed: ${transcriptError}` : ''}`;
      }).join('\n');
      handoff.text = `[${run.id}] Connected conversation ${handoff.reason === 'complete' ? this.options.completedLabel ?? 'completed' : `interrupted (${handoff.reason})`}. This describes the conversation ending, not proof that every task succeeded.\n${summary}\n${source}\n\n${fullChat(run.id)}`;
      run.report = handoff.text; this.save(run);
    }
    await this.report(handoff.text, { once: true });
    handoff.delivered = true; this.save(run);
  }
  /** A window in its own process keeps its transcript in its host's Pi sessions, which may go away: the handoff's evidence is a copy in this profile. */
  private keepTranscript(run: RunInfo) {
    const from = run.window?.session;
    if (run.sessionFile || !from || !existsSync(from)) return;
    const copy = join(this.profileDirectory, 'runs', `${run.id}.jsonl`);
    try {
      const own = windowEntries(from, run.id, run.window?.after);
      if (!own.length) return;
      atomicWrite(copy, own.map(entry => JSON.stringify(entry)).join('\n') + '\n');
      run.sessionFile = copy; this.save(run);
    } catch (error) { this.warn(`Could not copy the transcript of window ${run.id}: ${String(error)}`); return; }
    // Its turns, the handoff's too, count as this profile's, as a subagent's do.
    try { this.options.usage?.backfill(SessionManager.open(copy).getEntries(), run.parentSession, 'subagent', run.id); }
    catch (error) { this.warn(`Could not record the usage of window ${run.id}: ${String(error)}`); }
  }
  /** The window's own session writes the handoff: Pi sends it one more message, so the request repeats the window's last one and
   * the provider reads it from its cache. After a restart the session is reopened from its file; a close while it reopens doesn't
   * wait for it, and it is disposed once open. */
  private async writtenByWindow(run: RunInfo, live: AgentSession | undefined, signal: AbortSignal) {
    const sessionManager = live?.sessionManager ?? savedSession(run);
    if (!sessionManager) throw new Error('its transcript is missing or unreadable');
    if (!sessionManager.buildSessionProjection().messages.some(message => message.role === 'assistant')) throw new Error('it never answered');
    if (live) return await this.askForHandoff(live, run, signal);
    const model = this.find(run.model);
    if (!model) throw new Error(`its model ${run.model} is not available`);
    // No thinking level: the session restores the one it ran with.
    const opening = this.open({ id: run.id, directory: run.cwd, depth: run.depth, connected: true, model, sessionManager });
    await abortable(opening, signal);
    if (signal.aborted) {
      void opening.then(async session => { await this.shutdown(session); this.dispose(session); }, () => {});
      throw new Error('Pi is closing');
    }
    const session = await opening;
    try { return await this.askForHandoff(session, run, signal); }
    finally { await this.shutdown(session); this.dispose(session); }
  }
  private async askForHandoff(session: AgentSession, run: RunInfo, signal: AbortSignal) {
    // Its children that this ending stopped never reported to it, so it is told they were stopped.
    const stopped = this.history.descendants(run.id).filter(child => !child.machine && child.parentId === run.id && child.state !== 'completed' && child.state !== 'failed').map(child => child.id);
    const limit = AbortSignal.any([AbortSignal.timeout(this.options.windowHandoffTimeout ?? HANDOFF_TIMEOUT), signal]);
    limit.throwIfAborted();
    // It may check facts with tools first, as in any turn. The handoff is its final reply: text next to an earlier tool call never counts.
    let reply: AgentMessage | undefined;
    const off = session.subscribe(event => { if (event.type === 'message_end' && event.message.role === 'assistant') reply = event.message; });
    const abort = () => { void session.abort(); };
    limit.addEventListener('abort', abort, { once: true });
    // A tool that ignores the abort must not hold up closing or the fallback: the wait ends with `limit`, and the caller disposes the session.
    const prompting = session.prompt(windowHandoff(run.handoff?.reason ?? 'failed', { undelivered: undelivered(run), unread: run.handoff?.unread ?? [], stopped }), { expandPromptTemplates: false, source: 'extension' });
    prompting.catch(() => {});
    try { await abortable(prompting, limit); limit.throwIfAborted(); await prompting; }
    finally {
      limit.removeEventListener('abort', abort); off();
      this.options.usage?.backfill(session.sessionManager.getEntries(), run.parentSession, 'subagent', run.id);
    }
    if (reply?.role !== 'assistant') throw new Error('it did not answer');
    return withUndelivered(run, handoffText(reply));
  }
  /** Ends a run and its descendants; `cause` is said in its report (the user's Ctrl+X by default). */
  async stop(id: string, cause: StopCause = 'user') {
    const machine = this.history.records.get(id)?.machine;
    if (machine && this.remote) { await this.remote.call(machine, { action: 'stop', id }); return; }
    const live = this.running.get(id);
    if (!live) throw new Error(`No running subagent ${id}.`);
    const descendants: LiveRun[] = [];
    const collect = (run: LiveRun) => { descendants.push(run); for (const child of this.directChildren(run.info.id)) collect(child); };
    if (live.info.connected) this.inheritChildren(id);
    collect(live);
    const stopping = descendants.filter(run => transition(run.info, 'stopping'));
    for (const run of stopping) {
      if (run.info.connected) {
        run.info.handoff ??= { reason: 'owner-stopped' };
      } else run.stoppedBy ??= run === live ? cause : 'parent';
      run.wake?.();
      try { this.save(run.info); } catch (error) { this.warn(`Could not save stop status: ${String(error)}`); }
    }
    await Promise.allSettled(stopping.map(run => run.session.abort()));
  }
  /** The user's delete: stops the run and its descendants if they still work, lets their reports reach their parents, then deletes their files. */
  async remove(id: string) {
    const record = this.history.records.get(id);
    if (!record) throw new Error(`No subagent ${id}.`);
    if (record.machine && record.connected && isActiveRun(record)) throw new Error(`${id} is a connected window. Complete or close it before deleting it.`);
    if (record.machine && this.remote) {
      // 'deleted' frames can break the tree before the reply, or go missing entirely on reconnect.
      const descendants = new Set(this.history.descendants(id).map(child => child.id));
      await this.remote.call(record.machine, { action: 'delete', id });
      for (const child of this.history.descendants(id)) descendants.add(child.id);
      for (const child of descendants) this.forget(record.machine, child);
      this.forget(record.machine, id);
      return;
    }
    requireLocal(record);
    if (placement(record) === 'window') throw new Error(`${id} is a connected window in a Pi process of its own: it ends when that window runs /complete or closes, and can be deleted then.`);
    if (this.deleting.has(id)) throw new Error(`${id} is already being deleted.`);
    // A run that is live while being deleted reports its own deletion, even one a tell was resuming; a finished one has nothing left to say, so memory is told here.
    let reports = false;
    const runs = () => [id, ...this.history.descendants(id).map(run => run.id)], marked = new Set<string>();
    // An overlapping delete of a descendant keeps its own marks, so neither delete clears the other's.
    const mark = () => { for (const run of runs()) if (!this.deleting.has(run)) { marked.add(run); this.deleting.add(run); } };
    if (this.history.descendants(id).some(child => child.machine)) throw new Error('Delete this window’s remote agents first.');
    mark(); this.changed();
    try {
      // Launches and resumes register their runs before they settle, and a stopped parent can still have children launching.
      for (;;) {
        await Promise.allSettled(this.launches);
        const live = runs().flatMap(run => this.running.get(run) ?? []);
        if (!live.length) break;
        if (live.some(run => run.info.id === id)) reports = true;
        mark();
        await Promise.allSettled(live.map(run => this.stop(run.info.id)));
        await Promise.allSettled(live.map(run => run.completion));
      }
      mark();
      const records = runs().flatMap(run => this.history.records.get(run) ?? []);
      if (records.some(run => run.connected && !run.handoff?.delivered)) throw new Error(`${id} has a connected conversation whose handoff has not reached the main agent yet, so it was kept.`);
      for (const run of records.reverse()) this.history.remove(run.id); // Children first, so a failure never leaves one without its parent.
      if (!reports) this.memory.log('work', `[${id}] deleted by the user`);
    } finally { for (const run of marked) this.deleting.delete(run); this.changed(); }
  }
  /** Pi is closing: a handoff not written yet is left undelivered for the next start's recoverHandoffs(), and one being
   * written is aborted, so closing or /reload never waits on a model call. */
  deferHandoffs() { this.deferring.abort(); }
  async close() {
    this.closing = true; this.deferHandoffs();
    // Machine projections live only in history, never in the local running map.
    // Only work in progress is picked up at the next start: not paused runs waiting for the user, runs being stopped, or connected windows (they hand off).
    for (const { info } of this.running.values()) if (!info.connected) markForRestart(info);
    await Promise.allSettled([...this.running.keys()].map(id => this.stop(id, 'pi')));
    await Promise.allSettled(this.launches);
    await Promise.allSettled(this.completions);
  }
}
