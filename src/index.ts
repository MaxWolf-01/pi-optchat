import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { getSupportedThinkingLevels, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { parseArgs, parseSessionEntries, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext, type CustomEntry, type FileEntry, type SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { serveHome } from './remote/home.ts';
import { serveWorker } from './remote/worker.ts';
import { computerTool } from './computer-session.ts';
import { Memory } from './memory.ts';
import { storeFor } from './store.ts';
import { createCompressor } from './compactor.ts';
import { createForkCompressor, snapshot, Turns } from './fork.ts';
import { applyConfig, createProfile, describeOwner, holdProfile, isWindows, lastProfile, listProfiles, loadConfig, memoryDirectory, profilePath, readInstructions, type ModelChoice, rememberProfile, saveInstructions, ProfileBusyError, type ConfigPatch, type ProfileConfig } from './profiles.ts';
import { allowSearch, AT_WORK, CONTINUITY, FORK_DOC, IMPORT_GUIDANCE, SEARCH_DOC, TURN_REFRESHED, VIEW_DOC } from './core/prompts.ts';
import { MASTER, modelsHint } from './prompts.ts';
import { cachePayload, record } from './core/cache.ts';
import { saveImages } from './images.ts';
import { asUser, atWork, buildContext, logMessage, previousExchange, refreshFraction, REPORT_TYPE, RUN_BOUNDARY, takesNewInput, textContent, typedText } from './transcript.ts';
import { boundedMessage, refreshedRun, refreshBudget, refreshPoint } from './core/messages.ts';
import { registerReportRenderer, REPORT_CHANNEL, STATUS_CHANNEL, type ReportDetails } from './report-message.ts';
import { registerWindowTools, WINDOW_TOOLS } from './window-tools.ts';
import { memoryTools } from './tools.ts';
import { result, searchTool } from './core/tools.ts';
import { Children } from './agents.ts';
import { loadedBuiltins, modelsTool, refreshContextFiles, registerSpawn } from './child-session.ts';
import { isActiveRun, isHandingOff, type RunInfo } from './runs.ts';
import { exportBrowser } from './browser.ts';
import { Inbox } from './inbox.ts';
import { PendingReports, REPORT_RECEIPT, type Report, type ReportOptions } from './pending-reports.ts';
import { expandSkills, parseSkillBlocks } from './skills.ts';
import { checkpoint } from './checkpoint.ts';
import { pendingImport, prepareImport, runImport, discardImport, type ImportJob, type ImportProgress } from './import/job.ts';
import { parseSelection, stageSelection } from './import/plan.ts';
import { chooseImport, showProgress } from './import/ui.ts';
import { noteLimits, noteRefusal } from './limits.ts';
import { UsageLedger } from './usage.ts';
import { agentLabel, oneLine, showInspector, type InspectorPage } from './inspector.ts';
import { showAgentView } from './agent-view.ts';
import { inspectorShortcut, mountNavigation } from './navigation.ts';
import { createWindowTitler } from './window-title.ts';
import { joinHeadless, serveWindows } from './window-bridge.ts';
import { listAttachableAgents, type ImportAction } from './window-client.ts';
import { openConnectedWindow, registerConnectedRenderer } from './connected-window.ts';
import { openRemoteWindow, ROLE_STATUS, type Role } from './rpc-window.ts';
import { createHandoffSummarizer } from './handoff.ts';
import { mainTitle, TabTitle } from './title.ts';
import { showModelPicker, showSettings } from './settings-page.ts';
import { showMenu } from './menu.ts';

const binding = 'optchat.profile', workerBinding = 'optchat.worker-workspace';
// Worker session bindings identify a workspace, not the symlink used to reach it.
function workspacePath(dir: string) {
  const path = resolve(dir);
  try { return realpathSync.native(path); } catch { return path; }
}
/** The profile a session is bound to; the latest binding wins. */
function boundProfile(entries: readonly FileEntry[]) {
  const saved = entries.findLast((e): e is CustomEntry => e.type === 'custom' && e.customType === binding);
  return record(saved?.data) && typeof saved.data.name === 'string' ? saved.data.name : undefined;
}
const CONNECT_MODES = ['auto', 'join', 'off'] as const;
/** Print mode routes `process.stdout` to stderr so only the answer reaches stdout; the joined reply goes to fd 1 itself. */
async function printReply(text: string) {
  const bytes = Buffer.from(`${text}\n`);
  for (let at = 0; at < bytes.length;) {
    try { at += writeSync(1, bytes, at); }
    catch (error) { if (!record(error) || error.code !== 'EAGAIN') throw error; await new Promise(resolve => setTimeout(resolve, 10)); }
  }
}
interface Active { name: string; session: string; dir: string; config: ProfileConfig; memory: Memory; inbox: Inbox; reports: PendingReports; children: Children; usage: UsageLedger; unlock: () => Promise<void> }

/** OptChat's own version, read from the package.json beside src/ (in the checkout and the npm package alike); none if unreadable. */
export const version = ((): string | undefined => {
  try {
    const data: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return data && typeof data === 'object' && 'version' in data && typeof data.version === 'string' ? data.version : undefined;
  } catch { return undefined; }
})();
const brand = version ? `OptChat v${version}` : 'OptChat';

export default function optchat(pi: ExtensionAPI) {
  let active: Active | undefined;
  let remote: Awaited<ReturnType<typeof openConnectedWindow>> | undefined;
  /** `pi -p` on a profile another Pi owns: the prompt goes to a subagent in that Pi (--optchat-connect). */
  let joined: Awaited<ReturnType<typeof joinHeadless>> | undefined;
  /** An RPC session on a profile another Pi owns: a connected window whose agent runs here (--optchat-connect). */
  let rpcWindow: Awaited<ReturnType<typeof openRemoteWindow>> | undefined;
  let worker: Awaited<ReturnType<typeof serveWorker>> | undefined;
  let closeHome: (() => Promise<void>) | undefined;
  let closeWindows: (() => Promise<void>) | undefined;
  let recovery: Promise<void> | undefined;
  let run: AgentMessage[] = [];
  /** Finished turns, for summaries written as forks of them ("Fork summaries" as the profile opened), and the last request the
   * running turn sent, null on a model no fork can continue. */
  let turns: Turns | undefined, sent: { payload: Record<string, unknown>; model: Model<Api> } | null | undefined;
  /** The turn as it stands is one its summaries can fork: at its end, and where it moves into memory midway. */
  const finishTurn = () => {
    const reply = run.findLast(m => m.role === 'assistant');
    turns?.finish(sent && { ...sent, answer: reply ? textContent(reply.content, false) : '' });
    sent = undefined;
  };
  let previous: AgentMessage[] = [];
  let logged = 0;
  /** After a mid-turn refresh (#146), the run is sent from here on, after its task; 0 sends it whole. */
  let keep = 0;
  let view: string | undefined;
  let runStarted = false;
  /** The run was started by a custom message (`sendMessage` with `triggerTurn` while idle): its first message is that input, shown or hidden. */
  let wake = false;
  let fault: string | undefined;
  let idle = () => true;
  const receipts = new Map<AgentMessage, string>();
  let checkpoints = Promise.resolve();
  let importing = false;
  let stopping = false;
  let importController: AbortController | undefined;
  let importTask: Promise<void> | undefined;
  /** Where an import's choices come from (the terminal pickers or an app) and how it is followed once it runs. `ended`: it is over,
   * or never started, with `failure` if it failed. */
  type ImportPlan = Awaited<ReturnType<typeof stageSelection>>;
  type ImportStart = {
    choose: (job: ImportJob | undefined, signal: AbortSignal) => Promise<'resume' | ImportPlan | undefined>;
    follow: (job: ImportJob, run: (signal: AbortSignal, progress?: (value: ImportProgress) => void) => Promise<unknown>, signal: AbortSignal) => Promise<boolean>;
    ended?: (failure?: unknown) => void;
  };
  /** An app's start or resume (pi-optchat/files), waiting for `/optchat import app` to run it: only a command may start the new
   * session an import ends with. */
  let appImport: ImportStart | undefined;
  let importRun: Promise<unknown> | undefined;
  /** The app's import requests the profile socket waits on. An import's new session closes that socket, so their replies go first. */
  const replying = new Set<Promise<void>>();
  let unmountNavigation: (() => void) | undefined;
  let inspectorController: AbortController | undefined;
  const shortcut = inspectorShortcut();
  const title = new TabTitle();
  let working = false;
  let untitle: (() => void) | undefined;
  let unstatus: (() => void) | undefined;
  const showTitle = (ctx: ExtensionContext) => {
    const a = active;
    if (a) title.show(text => ctx.ui.setTitle(text), mainTitle(a.name, working, a.children.ids.length));
  };
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  pi.registerFlag('optchat-worker-window', { description: 'Join a connected window in this worker workspace (RPC only)', type: 'string' });
  pi.registerFlag('optchat-worker', { description: 'Serve remote agents in this dedicated workspace (RPC only)', type: 'string' });
  pi.registerFlag('optchat-profile', { description: 'OptChat profile (required for noninteractive sessions without a saved binding)', type: 'string' });
  pi.registerFlag('optchat-connect', { description: 'pi -p or RPC on a profile open in another Pi: auto (join it if busy, default), join (only join), off (error if busy)', type: 'string', default: 'auto' });
  pi.registerFlag('optchat-persist-window', { description: 'Keep an RPC connected window open across disconnects until /complete or an explicit end', type: 'boolean', default: false });
  pi.registerFlag('optchat-agent', { description: 'Open an existing background agent by exact ID in this terminal (TUI only; requires a running profile owner)', type: 'string' });
  /** `pi -p` joins with its prompt, an RPC session as a window running its own agent. JSON output carries Pi's own events, which a joined reply would bypass. */
  const connectFor = (ctx: ExtensionContext) => {
    if (ctx.mode !== 'print' && ctx.mode !== 'rpc') return 'off';
    const mode = pi.getFlag('optchat-connect') ?? 'auto';
    const known = CONNECT_MODES.find(m => m === mode);
    if (!known) { process.exitCode = 1; throw new Error(`--optchat-connect must be ${CONNECT_MODES.join(', ')}; got ${String(mode)}`); }
    return known;
  };
  /** Pi exits 0 after an extension error; a pipeline must see a failed join. */
  const joinProfile = async (name: string) => {
    try { return await joinHeadless(profilePath(name)); }
    catch (error) { process.exitCode = 1; throw error; }
  };
  // The main model follows the profile: each pick in Pi is saved to its config.json, and opening the profile picks it again.
  // `--model`/`--provider`/`--thinking` on Pi's command line win over the saved choice for as long as this Pi runs; `--models` only keeps a saved model inside its scope.
  const launch = parseArgs(process.argv.slice(2)), pinnedModel = launch.model !== undefined || launch.provider !== undefined;
  // `restored`: where the last restore left Pi. Pi fires thinking_level_select without awaiting it, so a handler may run after the restore; that state isn't a pick.
  let restoring = false, restored: ModelChoice | undefined;
  const sameChoice = (a: ModelChoice | undefined, b: ModelChoice) => a?.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
  const mainChoice = ({ model }: ExtensionContext): ModelChoice | undefined => model && { provider: model.provider, model: model.id, thinking: pi.getThinkingLevel() };
  const rememberMain = (ctx: ExtensionContext) => {
    // Read Pi's state, not the event: a model switch reports its thinking level before the model, and a late handler sees where both ended up.
    const a = active, main = mainChoice(ctx);
    if (restoring || !a || !main || sameChoice(restored, main)) return;
    restored = undefined;
    if (sameChoice(a.config.main, main)) return;
    try { applyConfig(a.dir, a.config, { main }); }
    catch (error) { ctx.ui.notify(`Could not save the main model to ${a.name}: ${errorText(error)}`, 'error'); }
  };
  pi.on('model_select', (_event, ctx) => rememberMain(ctx));
  pi.on('thinking_level_select', (_event, ctx) => rememberMain(ctx));
  const restoreMain = async (ctx: ExtensionContext, { name, config: { main } }: Active) => {
    restored = undefined;
    if (!main) {
      // Nothing saved yet: record where Pi is, so later opens keep this model instead of following Pi's default.
      if (!pinnedModel) rememberMain(ctx);
      return;
    }
    if (pinnedModel || launch.models && !ctx.scopedModels.some(({ model }) => model.provider === main.provider && model.id === main.model)) return;
    const model = ctx.modelRegistry.find(main.provider, main.model), thinking = launch.thinking ?? main.thinking;
    restoring = true;
    try {
      const current = ctx.model?.provider === main.provider && ctx.model.id === main.model;
      if (!model || !current && !await pi.setModel(model).catch(() => false)) {
        ctx.ui.notify(`${name}'s main model ${main.provider}/${main.model} is unavailable; keeping ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : 'Pi\'s default'}.`, 'warning');
        return;
      }
      pi.setThinkingLevel(thinking);
      restored = mainChoice(ctx);
    } finally { restoring = false; }
  };
  const required = () => { if (!active) throw new Error('Choose an OptChat profile first: /optchat profile'); return active; };
  /** The status line, and for RPC hosts what this Pi is to its profile (`optchat.role`). A window keeps both itself (rpc-window.ts). */
  const status = (ctx: ExtensionContext) => {
    if (rpcWindow) return;
    const a = active;
    if (ctx.mode === 'rpc') ctx.ui.setStatus(ROLE_STATUS, a ? JSON.stringify({ role: 'owner', profile: a.name } satisfies Role) : undefined);
    if (!a) { ctx.ui.setStatus('optchat', 'OptChat: choose profile'); return; }
    // A display only: a broken import journal is refused where it matters, never here.
    let note = '';
    try { note = importing ? ' · importing' : pendingImport(a.dir) ? ' · import paused: /optchat import' : ''; }
    catch { note = ' · import journal invalid'; }
    const handingOff = [...a.children.history.records.values()].filter(isHandingOff).length;
    ctx.ui.setStatus('optchat', `OptChat: ${a.name} · ${a.memory.root.length} messages · ${a.memory.pending} pending · ${a.children.ids.length} agents${handingOff ? ` · ${handingOff} handing off` : ''}${note}`);
  };
  /** The request's status message: OptChat's own line, then each line another extension adds on STATUS_CHANNEL, under OptChat's label. */
  const statusLine = (a: Active) => {
    const added: { lines: unknown[] } = { lines: [] };
    pi.events.emit(STATUS_CHANNEL, added);
    const extensions = added.lines.filter((line): line is string => typeof line === 'string' && line.trim() !== '').map(line => AT_WORK + line);
    return [atWork(a.children.working, a.children.openWindows) ?? [], extensions].flat().join('\n') || undefined;
  };
  const flush = () => {
    if (!active) return;
    while (logged < run.length) {
      const message = run[logged];
      const receipt = receipts.get(message);
      logMessage(active.memory, message, receipt); logged++;
      if (receipt?.startsWith(REPORT_RECEIPT)) active.reports.acknowledge(receipt);
      else if (receipt) active.inbox.acknowledge(receipt);
      receipts.delete(message);
    }
  };
  // Shown as a dark background box, not as the user's own message.
  const sendReport = (reports: PendingReports, report: Report) => {
    for (const { text, count, id } of reports.beginSend(report, !idle())) {
      pi.sendMessage<ReportDetails>({ customType: REPORT_TYPE, content: text, display: true, details: { count, id } },
        report.quiet ? { deliverAs: 'nextTurn' } : { triggerTurn: true, deliverAs: 'steer' });
    }
  };
  const deliverReport = async (text: string, options?: ReportOptions) => {
    const { reports, memory } = required();
    const report = reports.record(text, memory, options);
    if (report && !stopping) sendReport(reports, report);
  };
  const stop = async () => {
    const satellite = worker; worker = undefined; await satellite?.close();
    remote?.close(); remote = undefined; joined?.close(); joined = undefined;
    const window = rpcWindow; rpcWindow = undefined; await window?.close();
    inspectorController?.abort(); unmountNavigation?.(); unmountNavigation = undefined;
    stopping = true; importController?.abort(); await importTask?.catch(() => {});
    if (!active) return;
    const old = active;
    turns?.finish(); turns = undefined; sent = undefined;
    try {
      // Ending connected windows and recovery must not wait on handoff summaries: the next start writes and delivers them.
      old.children.deferHandoffs();
      await closeHome?.(); closeHome = undefined;
      await closeWindows?.(); closeWindows = undefined;
      await recovery;
      await old.children.close(); flush(); if (!pendingImport(old.dir)) old.inbox.recover(old.memory);
      // No checkpoint here: a host may kill Pi a second after asking it to stop (#220). The next turn's checkpoint commits what this wrote.
      await old.memory.close(); await checkpoints;
    } finally {
      await old.memory.close(); await old.unlock(); active = undefined;
      run = []; previous = []; logged = 0; keep = 0; view = undefined; runStarted = false; receipts.clear(); idle = () => true;
      untitle?.(); untitle = undefined; title.clear(); working = false;
      unstatus?.(); unstatus = undefined;
    }
  };
  const CONNECT = 'Start a connected subagent conversation here', BACK = 'Back';
  const chooseProfile = async (ctx: ExtensionContext): Promise<string | undefined> => {
    // Outside the TUI (print, json, RPC hosts) never pick or create a profile: a dialog would hang the host, and a guess could write into the wrong memory.
    if (ctx.mode !== 'tui') return undefined;
    const names = listProfiles(), last = lastProfile();
    if (last) names.sort((a, b) => Number(b === last) - Number(a === last));
    const selected = await ctx.ui.select('OptChat profile', [...names, '+ Create profile']);
    if (selected !== '+ Create profile') return selected;
    const name = (await ctx.ui.input('New profile name', 'work or personal'))?.trim();
    if (!name) return undefined;
    createProfile(name); return name;
  };
  // An unbound TUI session skips the picker when the choice is clear (#238): /new keeps the window's profile, then OPTCHAT_PROFILE, then a lone profile.
  const defaultProfile = (ctx: ExtensionContext, event: SessionStartEvent): string | undefined => {
    if (ctx.mode !== 'tui') return undefined;
    const names = listProfiles();
    // Pi reloads extensions on /new, so the window's profile is only in the previous session's file (written once it has a message).
    if (event.reason === 'new' && event.previousSessionFile) {
      try {
        const kept = boundProfile(parseSessionEntries(readFileSync(event.previousSessionFile, 'utf8')));
        if (kept && names.includes(kept)) return kept;
      } catch {}
    }
    const env = process.env.OPTCHAT_PROFILE?.trim();
    if (env) {
      if (names.includes(env)) return env;
      ctx.ui.notify(`OPTCHAT_PROFILE: no profile named ${env}.`, 'warning');
    }
    return names.length === 1 ? names[0] : undefined;
  };
  const openProfile = async (name: string, ctx: ExtensionContext) => {
    const dir = profilePath(name);
    if (!existsSync(dir)) throw new Error(`Profile ${name} does not exist. Use /optchat profile to create it.`);
    // Pi's RPC mode binds extensions twice after new_session/switch_session/fork/clone (setRebindSession, then rebindSession()),
    // so session_start can arrive again for the session this profile already serves. Taking the lock again would meet our own socket.
    // Only the same session is kept: another session without a session_shutdown still fails loudly below.
    if (active?.name === name && active.session === ctx.sessionManager.getSessionId()) { await restoreMain(ctx, active); showTitle(ctx); status(ctx); return; }
    const unlock = await holdProfile(storeFor(dir), dir, name, describeOwner({ profile: name, pid: process.pid, host: hostname(), cwd: ctx.cwd }), warning => ctx.ui.notify(warning, 'warning'));
    let openingMemory: Memory | undefined;
    try {
      const config = loadConfig(dir);
      const sessionId = ctx.sessionManager.getSessionId();
      const usage = new UsageLedger(dir);
      const account = (message: AssistantMessage) => usage.compression(message, 'compactor', sessionId);
      usage.backfill(ctx.sessionManager.getEntries(), sessionId);
      const reports = new PendingReports(dir);
      const accepted = () => config.summaryAcceptBytes;
      const compactor = createCompressor(ctx.modelRegistry, () => config.compactor, { onUsage: account, limits: dir, accepted });
      turns = config.forkSummaries ? new Turns() : undefined;
      const compress = turns ? createForkCompressor(ctx.modelRegistry, turns, () => config.compactor.thinking, compactor, {
        onUsage: reply => { account(reply); noteRefusal(dir, reply.errorMessage); }, onHeaders: headers => noteLimits(dir, headers),
        accepted, gist: () => config.mergeGist }) : compactor;
      const memory = await Memory.open(memoryDirectory(dir), compress, { warn: warning => ctx.ui.notify(warning, 'error'), jobs: config.jobs, lazy: config.lazyMerges, keep: config.summaryAcceptBytes, mergesAfter: turns?.begun });
      openingMemory = memory;
      const inbox = new Inbox(dir);
      const recovered = pendingImport(dir) ? 0 : inbox.recover(memory);
      if (recovered) ctx.ui.notify(`Recovered ${recovered} unanswered inputs into ${name}'s memory. Ask to continue them when ready.`, 'info');
      // Older app owners recognize only the original handoff heading. TUI and other RPC hosts need no compatibility label.
      const legacy = ctx.mode === 'rpc' && pi.getFlag('optchat-connect') === 'off' && launch.appendSystemPrompt?.length
        && !launch.appendSystemPrompt.some(text => text.includes(WINDOW_TOOLS));
      const children = new Children(memory, ctx.modelRegistry, () => config.subagent, () => `${readInstructions(dir)}\n\n${IMPORT_GUIDANCE}`,
        deliverReport, text => ctx.ui.notify(text, 'error'), dir, { allowComputer: true, parentSession: sessionId, usage, limits: dir, builtins: () => loadedBuiltins(pi), settings: () => config, hold: (batch, texts) => reports.hold(batch, texts),
          completedLabel: legacy ? 'completed by user' : undefined,
          summarizeHandoff: createHandoffSummarizer(ctx.modelRegistry, () => config.compactor, account, undefined, dir) });
      reports.recover(memory);
      rememberProfile(name);
      active = { name, session: sessionId, dir, config, memory, inbox, reports, children, usage, unlock }; fault = undefined; idle = () => ctx.isIdle();
      syncComputer(children.computerReady, children.computerMachines);
      await restoreMain(ctx, active);
      if (ctx.mode === 'tui') unmountNavigation = mountNavigation(ctx, children, memory, shortcut, page => { void inspect(ctx, page); });
      // A one-shot run (`pi -p`, JSON) exits after its own prompt, which would end every conversation connected to it.
      if (ctx.mode !== 'print' && ctx.mode !== 'json') closeWindows = await serveWindows(dir, children, () => !stopping && !importing && !pendingImport(dir), deliverReport, {
        configure: patch => configure(ctx, patch),
        generateTitle: createWindowTitler(children, ctx.modelRegistry, () => config.compactor, account, dir),
        importer: (action, text) => { const reply = importFromApp(ctx, action, text); replying.add(reply); return reply; },
      });
      if (ctx.mode === 'tui' || ctx.mode === 'rpc') closeHome = await serveHome(dir, children, () => !stopping && !importing && !pendingImport(dir), text => ctx.ui.notify(text, 'error'));
      untitle = children.subscribe(() => { showTitle(ctx); status(ctx); }); showTitle(ctx);
      unstatus = memory.onChange(() => status(ctx));
      status(ctx);
      // An RPC host (the OptChat app) shows the profile itself; the banner would sit over its first prompt every start.
      if (ctx.mode !== 'rpc') ctx.ui.notify(`${brand} · ${name} · ${memory.root.length} messages\nCompactor: ${config.compactor.provider}/${config.compactor.model} (${config.compactor.thinking})`, 'info');
      const queuedReports = reports.ready;
      if (!pendingImport(dir)) {
        // Queued before handoff recovery can start a turn, so a saved window start goes in ahead of that window's handoff.
        for (const r of queuedReports) if (r.quiet) sendReport(reports, r);
        const recover = (work: Promise<void>, what: string) => work.catch(error => ctx.ui.notify(`${what}: ${errorText(error)}`, 'error'));
        // Only an interactive Pi picks cut-off subagents up by itself: a one-shot headless run would stop them again as it exits,
        // and an RPC host (the OptChat app) asks its user first, then sends `resume-cut-off` (pi-optchat/files' resumeCutOff).
        recovery = Promise.all([recover(children.recoverHandoffs(), 'Handoff recovery'), ...ctx.mode === 'tui' ? [recover(children.resumeCutOff(), 'Resuming subagents')] : []]).then(() => {});
      }
      setImmediate(() => { if (active?.memory === memory && !pendingImport(dir)) for (const r of queuedReports) if (!r.quiet) sendReport(reports, r); });
    } catch (error) {
      await closeHome?.(); closeHome = undefined;
      await closeWindows?.(); closeWindows = undefined;
      untitle?.(); untitle = undefined; title.clear();
      unstatus?.(); unstatus = undefined;
      if (active && active.memory === openingMemory) {
        unmountNavigation?.(); unmountNavigation = undefined;
        await active.children.close(); active = undefined;
      }
      await openingMemory?.close();
      await unlock(); throw error;
    }
  };

  /** A busy profile, joined as `pi -p` (its prompt goes to the owner) or as an RPC window (its agent runs here). */
  const joinBusy = async (name: string, ctx: ExtensionContext, options: Parameters<typeof openRemoteWindow>[3] = {}) => {
    if (ctx.mode !== 'rpc') { joined = await joinProfile(name); return; }
    const old = rpcWindow; rpcWindow = undefined; await old?.close();
    rpcWindow = await openRemoteWindow(pi, ctx, name, { persistent: pi.getFlag('optchat-persist-window') === true, ...options }); fault = undefined;
  };
  /** Opens `name` here, or joins it where --optchat-connect says to; a busy profile it may not join throws ProfileBusyError. */
  const openOrJoin = async (name: string, ctx: ExtensionContext) => {
    const connect = connectFor(ctx);
    if (connect === 'join') return joinBusy(name, ctx, { requireOwner: true });
    try { await openProfile(name, ctx); }
    catch (error) {
      if (error instanceof ProfileBusyError && connect === 'auto') return joinBusy(name, ctx);
      throw error;
    }
  };
  pi.on('session_start', async (event, ctx) => {
    stopping = false;
    const entries = ctx.sessionManager.getEntries(), boundName = boundProfile(entries);
    // A session with conversation in it belongs to its profile. One that is only bound (a fresh `/optchat profile` session) may still pick another.
    const populated = entries.some(e => e.type === 'message' || e.type === 'custom_message');
    const settled = boundName !== undefined && populated;
    const savedWorker = entries.findLast((e): e is CustomEntry => e.type === 'custom' && e.customType === workerBinding);
    const flag = pi.getFlag('optchat-profile');
    try {
      const workspace = pi.getFlag('optchat-worker');
      const windowDir = pi.getFlag('optchat-worker-window');
      if (windowDir !== undefined) {
        if (ctx.mode !== 'rpc' || typeof windowDir !== 'string' || !windowDir.trim() || workspace !== undefined || pi.getFlag('optchat-agent') !== undefined)
          throw new Error('--optchat-worker-window needs an RPC workspace and cannot run with --optchat-worker or --optchat-agent.');
        // A display name is not an identity: only a session we bound to this workspace may bring history.
        const dir = workspacePath(windowDir);
        if ((populated || savedWorker) && savedWorker?.data !== dir)
          throw new Error('This session does not belong to this worker workspace. Open a fresh session.');
        if (rpcWindow?.session === ctx.sessionManager.getSessionId()) return;
        await joinBusy(typeof flag === 'string' ? flag : 'remote', ctx, { workspace: dir, requireOwner: true });
        if (!savedWorker) pi.appendEntry(workerBinding, dir);
        return;
      }
      if (savedWorker) throw new Error('This session belongs to a worker workspace. Reopen it with --optchat-worker-window.');
      if (workspace !== undefined) {
        if (ctx.mode !== 'rpc' || typeof workspace !== 'string' || !workspace.trim() || flag !== undefined) throw new Error('--optchat-worker needs an RPC workspace, not a profile.');
        worker ??= await serveWorker(workspacePath(workspace), ctx.cwd, ctx.modelRegistry, text => ctx.ui.notify(text, 'error'), {
          builtins: () => loadedBuiltins(pi), shutdown: ctx.shutdown,
        });
        return;
      }
      if (boundName && typeof flag === 'string' && flag !== boundName) throw new Error(`Session belongs to ${boundName}; cannot resume it as ${flag}.`);
      // RPC binds extensions twice after new_session and the like (see openProfile): the window already serves this session.
      if (rpcWindow?.session === ctx.sessionManager.getSessionId()) return;
      const agentId = pi.getFlag('optchat-agent');
      if (agentId !== undefined) {
        if (typeof agentId !== 'string' || !agentId.trim()) throw new Error('--optchat-agent requires an exact agent ID');
        if (ctx.mode !== 'tui') { process.exitCode = 1; throw new Error('--optchat-agent requires interactive Pi (not print, JSON or RPC mode)'); }
        if (settled) throw new Error('This session already contains a main conversation. Open the agent in a fresh Pi session.');
        const name = boundName ?? (typeof flag === 'string' ? flag : undefined);
        if (!name) throw new Error('--optchat-agent needs a profile: pass --optchat-profile');
        remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text), agentId);
        fault = undefined;
        // Pi sets its own title after session_start; retain the attached window title too.
        for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
        return;
      }
      let name = boundName ?? (typeof flag === 'string' ? flag : defaultProfile(ctx, event) ?? await chooseProfile(ctx));
      if (connectFor(ctx) === 'join' && !name) { process.exitCode = 1; throw new Error('--optchat-connect join needs a profile: pass --optchat-profile'); }
      for (;;) {
        if (!name) { status(ctx); return; }
        try { await openOrJoin(name, ctx); break; }
        catch (error) {
          if (!(error instanceof ProfileBusyError) || ctx.mode !== 'tui') throw error;
          // A resumed conversation already belongs to this profile, so another profile needs a new session (/optchat profile).
          // Older owners have no listing protocol. Keep their existing Connect/Back menu rather than failing startup.
          const listed = settled ? undefined : await listAttachableAgents(profilePath(name)).catch(() => undefined);
          const agents = listed ?? [];
          const hint = listed?.length === 0 ? '\nNo background agents are running. Ask the main agent to start one.' : '';
          const labels = new Map(agents.map(agent => [`Open subagent ${agent.id} · ${agent.state} · ${agentLabel(agent).slice(0, 80)}`, agent.id]));
          const choice = await ctx.ui.select(`${name} is open in another window\n${error.owner}${hint}`,
            [CONNECT, ...labels.keys(), ...(settled ? [] : [BACK])]);
          const agentId = choice && labels.get(choice);
          if (agentId) {
            try {
              remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text), agentId, true);
              fault = undefined;
              // An attached terminal saves no profile binding: its Pi session never persists, so there is nothing to resume.
              for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
              return;
            } catch (error) {
              ctx.ui.notify(errorText(error), 'error');
              continue; // It may have finished while the menu was open: refresh, never spawn a replacement.
            }
          }
          if (choice === CONNECT) { remote = await openConnectedWindow(pi, ctx, name, text => title.show(t => ctx.ui.setTitle(t), text)); fault = undefined; break; }
          if (choice !== BACK) throw error;
          name = await chooseProfile(ctx);
        }
      }
      if (name !== boundName) pi.appendEntry(binding, { name });
    } catch (error) {
      if (active) await stop().catch(() => {});
      if (ctx.mode === 'rpc') status(ctx); // The host learns no profile is open; the TUI keeps its line next to the error.
      fault = errorText(error);
      // Pi reports a throwing handler on stderr (print) or as an extension_error event (RPC); notify there is a no-op or easy to miss.
      if (ctx.mode !== 'tui') throw error;
      ctx.ui.notify(fault, 'error');
    }
    // Pi sets its own title once every session_start handler has finished, so put ours back afterwards.
    for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
  });
  pi.on('session_info_changed', () => title.reapply()); // Pi retitles the tab on session renames, just before this.
  pi.on('session_shutdown', stop);
  // Pi shows nothing when a switch is cancelled, so say why and what lets it through.
  const blockSwitch = (command: string, ctx: ExtensionContext) => {
    const children = active?.children, runs = children?.active ? children.ids.flatMap(id => children.live(id)?.info ?? []) : [];
    const label = (run: RunInfo) => !isActiveRun(run) ? 'finishing' : run.connected ? 'connected window'
      : run.state === 'paused' ? 'interrupted, waiting for you' : run.state === 'stopping' ? 'stopping' : 'working';
    const own = runs.filter(run => !run.connected), it = own.length === 1 ? 'it' : 'them';
    const how = [
      ...own.length ? [own.some(run => run.state === 'paused') ? `Open ${it} in /optchat agents and message ${it} to resume, or press Ctrl+X twice to stop.`
        : `Wait for ${it} to finish, or open ${it} in /optchat agents and press Ctrl+X twice.`] : [],
      ...runs.length > own.length ? [own.length || runs.length > 1 ? 'A connected window\'s agent ends when its window runs /complete or closes.' : 'It ends when that window runs /complete or closes.'] : [],
    ];
    const why = remote && !remote.ended ? 'in a connected window. Run /complete to end this conversation, then open a new Pi window.'
      : importing ? 'while an import is open. Close the import dialog or pause the import (Escape), then try again.'
      : !children?.active ? undefined
      : !runs.length ? 'while agents are starting or finishing. Try again in a moment.'
      : `while ${runs.length === 1 ? '1 agent is' : `${runs.length} agents are`} active: ${runs.map(run => `${run.id} (${label(run)})`).join(', ')}. ${how.join(' ')}`;
    if (!why) return undefined;
    ctx.ui.notify(`${command} is blocked ${why}`, 'warning');
    return { cancel: true };
  };
  pi.on('session_before_switch', (event, ctx) => blockSwitch(event.reason === 'new' ? '/new' : '/resume', ctx));
  pi.on('session_before_fork', (event, ctx) => blockSwitch(event.position === 'at' ? '/clone' : '/fork', ctx));
  pi.on('input', async (event, ctx) => {
    if (worker) {
      ctx.ui.notify('This OptChat worker cannot accept direct prompts. Open a worker window instead.', 'error');
      return { action: 'handled' };
    }
    if (joined) {
      try {
        if (event.images?.length) throw new Error('Joining a running profile accepts text only; provide a file path for the agent to read.');
        await printReply(await joined.ask(event.text, ctx.cwd));
      } catch (error) { process.stderr.write(`OptChat: ${errorText(error)}\n`); process.exitCode = 1; }
      return { action: 'handled' };
    }
    if (rpcWindow) {
      // A prompt after /complete starts the next connected conversation, as new_session would, without the one before in its context.
      if (rpcWindow.completed) {
        try { await joinBusy(rpcWindow.profile, ctx, { workspace: rpcWindow.workspace }); }
        catch (error) { ctx.ui.notify(errorText(error), 'error'); return { action: 'handled' }; }
      }
      if (event.source === 'extension') return { action: 'continue' };
      const expanded = expandSkills(event.text, pi.getCommands(), { onError: (path, error) => ctx.ui.notify(`Could not read skill ${path}: ${errorText(error)}`, 'warning') });
      return expanded ? { action: 'transform', text: expanded } : { action: 'continue' };
    }
    if (remote) {
      try {
        if (event.images?.length) throw new Error('Connected windows currently accept text only; provide a file path for the agent to read.');
        await remote.submit(event.text);
      } catch (error) { ctx.ui.notify(errorText(error), 'error'); ctx.ui.setEditorText(event.text); }
      return { action: 'handled' };
    }
    if (!active) {
      // Without a profile or flag, a headless run is plain Pi. A requested profile that failed to open refuses instead of running without memory.
      if (ctx.mode !== 'tui' && !fault) return { action: 'continue' };
      ctx.ui.notify(fault ?? 'Select a profile with /optchat profile before chatting.', 'error'); return { action: 'handled' };
    }
    if (importing || pendingImport(active.dir)) { ctx.ui.notify('This profile has an import in progress. Use /optchat import to resume or discard it, or switch profiles.', 'info'); return { action: 'handled' }; }
    if (event.source === 'extension') return { action: 'continue' };
    try { active.inbox.record(event.text, event.streamingBehavior !== undefined); }
    catch (error) { ctx.ui.notify(`Could not save input: ${errorText(error)}`, 'error'); return { action: 'handled' }; }
    const expanded = expandSkills(event.text, pi.getCommands(), { onError: (path, error) => ctx.ui.notify(`Could not read skill ${path}: ${errorText(error)}`, 'warning') });
    return expanded ? { action: 'transform', text: expanded } : { action: 'continue' };
  });
  pi.on('agent_start', (_event, ctx) => { working = true; showTitle(ctx); });
  // Every run starts here, reports sent while Pi is idle too (Pi 1.2+).
  pi.on('before_agent_start', async (event, ctx) => {
    if (active || rpcWindow) windowTools(ctx, event.systemPromptOptions.appendSystemPrompt, !!rpcWindow);
    if (rpcWindow) { await rpcWindow.beforeRun(event, syncSpawn, syncComputer); return; }
    const desktop = syncComputer(active ? await active.children.computerForTurn() : false, active?.children.computerMachines);
    if (!active) return; // Plain Pi run: leave Pi's own prompt untouched.
    const a = active;
    flush(); run = []; logged = 0; keep = 0; view = undefined; runStarted = true; wake = event.messageType === 'custom';
    previous = a.config.previousExchange ? previousExchange(ctx.sessionManager.getBranch(), a.config.previousExchangeKB * 1000) : [];
    pi.appendEntry(RUN_BOUNDARY, { state: 'start' });
    // Pi's own prompt sections (AGENTS.md files, skills, cwd) stay; the profile's instructions go last.
    syncSearch(a.config);
    event.systemPromptOptions.customPrompt = allowSearch(`${MASTER}\n\n${modelsHint(a.config.subagent)}\n\n${VIEW_DOC}${a.config.previousExchange ? CONTINUITY : ''}${a.config.memorySearch ? SEARCH_DOC : ''}${turns ? FORK_DOC : ''}`, a.config.memorySearch);
    event.systemPromptOptions.sections.instructions = [readInstructions(a.dir), IMPORT_GUIDANCE, syncSpawn(a.children.remote?.machines, a.config), desktop].filter(Boolean).join('\n\n');
    refreshContextFiles(event.systemPromptOptions);
  });
  const DUPLICATE_REPORT = '(duplicate report, already delivered)';
  pi.on('message_end', async (event, ctx) => {
    if (!active || !runStarted) return;
    const bounded = boundedMessage(event.message);
    // Pi puts the message that starts a run first, before any context it or other extensions inject.
    const message = asUser(bounded, wake); if (bounded.role !== 'system') wake = false;
    // Before the message is logged, so the image its text names is already there for zoom; zoom's own images are kept already.
    if (message.role === 'user' || message.role === 'toolResult' && message.toolName !== 'zoom') {
      try { await saveImages(active.memory.store, message.content); }
      catch (error) { ctx.ui.notify(`OptChat could not keep an image: ${errorText(error)}`, 'warning'); }
    }
    if (!active) return;
    let ahead = -1;
    if (message.role === 'user') {
      try {
        const text = textContent(message.content);
        if (bounded.role === 'custom' && bounded.customType === REPORT_TYPE) {
          const { reports, memory } = active;
          const id = record(bounded.details) && typeof bounded.details.id === 'string' ? bounded.details.id : undefined;
          const receipt = reports.receiptFor({ text, id }, memory, [...receipts.values()]);
          if (!receipt) return { message: { ...bounded, content: DUPLICATE_REPORT, display: false } };
          receipts.set(message, receipt);
          // Pi puts a quiet report it held (a window's start) after the report that starts the turn (its handoff): it goes first.
          if (logged === 0 && reports.isQuiet(receipt)) {
            const at = run.findLastIndex(m => m.role === 'user' && !reports.isQuiet(receipts.get(m)));
            if (receipts.get(run[at])?.startsWith(REPORT_RECEIPT)) ahead = at;
          }
        } else {
          // The inbox journaled the typed input: match without image references or Pi's image notes.
          const typed = typedText(message.content), skills = parseSkillBlocks(typed.bare);
          let receipt = active.inbox.claim(typed.text) ?? active.inbox.claim(typed.bare)
            ?? (skills ? active.inbox.claimSkillBlocks(skills.names, skills.body) : undefined);
          if (!receipt) { active.inbox.record(text); receipt = active.inbox.claim(text); }
          if (receipt) receipts.set(message, receipt);
        }
      } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    if (ahead >= 0) run.splice(ahead, 0, message); else run.push(message);
    if (view !== undefined) {
      try { flush(); } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    if (bounded !== event.message) return { message: bounded };
  });
  pi.on('context_with_system', async (event, ctx) => {
    if (rpcWindow) return { messages: rpcWindow.context(event.messages) };
    try {
      if (!active) return; // Plain Pi run: pass context through unmodified.
      const a = required();
      if (importing || pendingImport(a.dir)) throw new Error('Profile is unavailable while importing.');
      if (fault) throw new Error(fault);
      if (view === undefined) {
        // A misconfigured summarizer retries forever, so say why instead of spinning silently.
        let shown: string | undefined;
        const show = () => {
          const error = a.memory.lastError;
          const text = `Waiting for OptChat summaries…${error ? ` failing: ${oneLine(error)}${error.includes('/optchat') ? '' : ' (see /optchat model)'}` : ''}`;
          if (text !== shown) ctx.ui.setWorkingMessage(shown = text);
        };
        show();
        const unsubscribe = a.memory.onChange(show);
        try { await a.memory.settle(ctx.signal); } finally { unsubscribe(); ctx.ui.setWorkingMessage(); }
        view = a.memory.render(); // Capture old history before logging the new input.
        turns?.start(); // Summaries of this turn's messages fork it once it ends.
        flush();
      }
      // A turn past its budget moves its steps into the view, keeping the task and the last tool call whole (#146).
      const refresh = refreshPoint(run, keep, refreshBudget(ctx.model?.contextWindow, refreshFraction(a.config.refreshAt)));
      if (refresh) {
        const { cut, size } = refresh, began = Date.now();
        ctx.ui.setWorkingMessage(`OptChat: moving this turn's ${Math.round(size / 4000)}k tokens into memory…`);
        try { flush(); finishTurn(); await a.memory.settle(ctx.signal); } finally { ctx.ui.setWorkingMessage(); }
        view = a.memory.render(); keep = cut;
        turns?.start();
        ctx.ui.notify(`OptChat moved ${Math.round(size / 4000)}k tokens of this turn into memory (${((Date.now() - began) / 1000).toFixed(1)}s).`, 'info');
      }
      // Built on every call that carries it, unlike the view, so it is never out of date; it goes last, after everything cached.
      return { messages: buildContext(event.messages, refreshedRun(run, keep, TURN_REFRESHED), view, ctx.getSystemPrompt(), previous, takesNewInput(run) ? statusLine(a) : undefined) };
    } catch (error) {
      // Pi catches extension errors. Explicitly abort so it cannot fall back to old context.
      ctx.abort();
      try { flush(); } catch (persistenceError) { fault = errorText(persistenceError); }
      ctx.ui.notify(errorText(error), 'error');
      return { messages: [{ role: 'system', content: 'OptChat context unavailable. Stop.', timestamp: 0 }] };
    }
  });
  pi.on('before_provider_request', (event, ctx) => {
    if (ctx.model?.api !== 'anthropic-messages') { sent = null; return event.payload; }
    const payload = cachePayload(event.payload), copy = turns && snapshot(payload);
    sent = copy && { payload: copy, model: ctx.model };
    return payload;
  });
  pi.on('cache_warming_decision', () => ({ action: 'stop' }));
  pi.on('session_before_compact', (_event, ctx) => {
    if (rpcWindow) return; // Its conversation isn't in memory: Pi's compaction keeps it in bounds.
    ctx.ui.notify('OptChat manages history between turns. Pi compaction is disabled; an exceptionally long single run may require stopping and continuing in a new turn.', 'info');
    return { cancel: true };
  });
  const collectUsage = (ctx: ExtensionContext) => {
    try { active?.usage.backfill(ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionId()); }
    catch (error) { ctx.ui.notify(`Could not save usage: ${errorText(error)}`, 'error'); }
  };
  // How much of the subscription's limits is used, as each answer's headers say it: the main chat's here, its agents' and the
  // compactor's where they are made. Kept for an app to show; only the Pi that holds the profile writes it. So a chat in a
  // connected window that runs in its own Pi saves nothing, and the snapshot is as old as this Pi's latest answer.
  pi.on('after_provider_response', event => { if (active) noteLimits(active.dir, event.headers); });
  pi.on('turn_end', (event, ctx) => {
    collectUsage(ctx);
    if (active && event.message.role === 'assistant') noteRefusal(active.dir, event.message.errorMessage);
  });
  pi.on('agent_settled', async (_event, ctx) => {
    collectUsage(ctx);
    finishTurn();
    try { flush(); active?.inbox.dropReturned(); } catch (error) { fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    // A report steered into this run that never reached it (Esc or a dequeue cleared Pi's queue) is sent again, now as its own turn.
    if (active && !fault && !stopping) for (const r of active.reports.steered) sendReport(active.reports, r);
    if (runStarted) pi.appendEntry(RUN_BOUNDARY, { state: 'end' });
    runStarted = false; status(ctx);
    working = false; showTitle(ctx);
    if (active) {
      const dir = active.dir;
      checkpoints = checkpoints.then(() => checkpoint(dir)).catch(error => ctx.ui.notify(`Local checkpoint failed: ${errorText(error)}`, 'error'));
      await checkpoints;
    }
  });
  registerConnectedRenderer(pi);
  registerReportRenderer(pi);
  // A report from another extension goes the way a subagent's does: journaled, then a turn of its own or steered into the running one.
  pi.events.on(REPORT_CHANNEL, data => {
    if (!record(data) || typeof data.text !== 'string' || !data.text.trim() || !active || stopping || importing) return;
    const { dir, reports, memory } = active;
    let report: Report | undefined;
    try { if (!pendingImport(dir)) report = reports.record(data.text, memory); } catch {} // Not journaled: it stays with its sender.
    if (!report) return;
    data.taken = true;
    sendReport(reports, report);
  });
  const memory = (signal?: AbortSignal) => rpcWindow?.memory(signal) ?? required().memory;
  const [zoom, date] = memoryTools(memory, (id, page, signal) => rpcWindow ? rpcWindow.page(id, page, signal) : required().children.page(id, page, signal));
  pi.registerTool(zoom); pi.registerTool(date);
  pi.registerTool({ ...searchTool(memory), defaultActive: false });
  // The tool and its prompt line change together, once per toggle, so the cached prefix is otherwise stable.
  const syncSearch = ({ memorySearch }: ProfileConfig) => {
    const tools = pi.getActiveTools();
    if (tools.includes('search') !== memorySearch) pi.setActiveTools(memorySearch ? [...tools, 'search'] : tools.filter(name => name !== 'search'));
  };
  const syncComputer = computerTool(pi, (task, cwd, signal) => {
    if (!rpcWindow) return required().children.computer(task, cwd, signal);
    const { machine, ...local } = task;
    return machine === undefined || machine === '@local' ? rpcWindow.delegate('computer', JSON.stringify(local), signal)
      : rpcWindow.delegate('computer-machine', JSON.stringify(task), signal);
  });
  const windowTools = registerWindowTools(pi, id => required().children.queueWindowCompletion(id));
  const syncSpawn = registerSpawn(pi, { label: 'Spawn background agents',
    description: 'Start background subagents, returning IDs immediately. Use only when the user asks. Give each task the cwd of the project it works on, so the subagent starts there with that project\'s AGENTS.md. Leave a task\'s model unset for the profile\'s default; name one only when the user asks, with an id from models(). Each receives the current memory view and read-only zoom/date. Whether children may delegate further, and how many agents may run at once, is set per profile. Completion reports arrive automatically; never poll or sleep waiting for them.',
    async execute(_id, args, signal, _update, ctx) {
      if (rpcWindow) return result(await rpcWindow.spawn(args));
      const text = await required().children.start(args.tasks, ctx.cwd, signal, undefined, args.adopt, args.machine); status(ctx);
      return result(text);
    },
  });
  pi.registerTool(modelsTool(provider => rpcWindow ? rpcWindow.delegate('models', provider) : required().children.models(provider)));
  pi.registerTool({ name: 'tell', label: 'Tell background agent', description: 'Send a message to a subagent or connected window. A running one gets it at its next tool boundary. A finished subagent you started is resumed with its earlier conversation, and its new report arrives automatically.',
    parameters: Type.Object({ id: Type.String(), message: Type.String(), adopt: Type.Optional(Type.Array(Type.String(), { minItems: 1,
      description: 'Main only: hand these subagent IDs from your own tree to an open connected window. Pick agents on one machine. The window gets their reports and any finished results.' })) }),
    async execute(_id, args, signal) {
      if (args.adopt) {
        if (rpcWindow) throw new Error('Only Main can hand subagents to a window.');
        return result(await required().children.handover(args.id, args.message, args.adopt));
      }
      return result(rpcWindow ? await rpcWindow.delegate('tell', JSON.stringify(args), signal) : await required().children.tell(args.id, args.message, 'manager', undefined, signal));
    },
  });

  pi.registerTool({ name: 'tell_main', label: 'Message main agent', defaultActive: false,
    description: 'Send the main chat\'s agent a message while this conversation stays open: when the user asks you to tell it something, or for a question or finding it needs now. Its reply can arrive as guidance; continue useful work instead of polling. The handoff on Complete carries the rest, so don\'t repeat everything.',
    parameters: Type.Object({ message: Type.String() }),
    async execute(_id, args) {
      if (!rpcWindow) throw new Error('Only a connected window has a main chat to message.');
      await rpcWindow.tell(args.message, 'agent');
      return result(rpcWindow.workspace ? 'Message saved for delivery to the main agent.' : 'Message sent to the main agent.');
    },
  });

  /** The settings page's options: every model Pi is logged in to, with the thinking levels it takes, sorted so each provider's models sit together. */
  const settingsOptions = (ctx: ExtensionContext, a: Active) => ({ profile: a.name, config: a.config, refreshComputer: () => a.children.refreshComputer(),
    models: ctx.modelRegistry.getAvailable().map(m => ({ name: `${m.provider}/${m.id}`, thinking: getSupportedThinkingLevels(m) })).sort((x, y) => x.name.localeCompare(y.name)),
    dir: a.dir });
  const checkModel = (ctx: ExtensionContext, label: string, choice: ModelChoice) => {
    // The models the settings page lists, matched by provider and ID apart: a model ID may contain a slash.
    if (!ctx.modelRegistry.getAvailable().some(m => m.provider === choice.provider && m.id === choice.model && getSupportedThinkingLevels(m).includes(choice.thinking)))
      throw new Error(`${label}: ${choice.provider}/${choice.model} with thinking ${choice.thinking} is not offered by this Pi; it lists the models it is logged in to.`);
  };
  /** Another app's settings change, through the profile socket: what the settings page offers and does, without the page. */
  const configure = (ctx: ExtensionContext, patch: ConfigPatch) => {
    const a = required();
    for (const role of ['compactor', 'subagent', 'computer'] as const) if (patch[role]) checkModel(ctx, role, patch[role]);
    applyConfig(a.dir, a.config, patch);
    if ('computerUse' in patch || 'computerLocal' in patch) a.children.refreshComputer();
    else if ('computer' in patch || 'computerPermissionMode' in patch) a.children.remote?.refreshComputers();
  };
  /** Another app's import, through the profile socket: what /optchat import does, with the app's choices instead of the pickers. */
  const importFromApp = async (ctx: ExtensionContext, action: ImportAction, text: string) => {
    const a = required();
    if (action === 'import-pause') {
      // Only a run: a terminal's import still in its dialogs is the terminal's to cancel. Replies once the run has saved where it paused.
      if (!importRun) throw new Error('No import is running in this profile.');
      importController?.abort(); await importRun.catch(() => {}); return;
    }
    if (importing || appImport) throw new Error('An import is already open in this profile.');
    if (action === 'import-discard') { discardImport(a.dir); status(ctx); return; }
    // `import-resume-model` resumes like `import-resume`, with the job's saved model: it only keeps older owners from resuming without it.
    const starting = action === 'import-start' || action === 'import-start-model' || action === 'import-start-entries';
    const selection = starting ? parseSelection(text) : undefined;
    if (action === 'import-start-model' && !selection?.model) throw new Error('Invalid import selection');
    if (action === 'import-start-entries' && !selection?.entries) throw new Error('Invalid import selection');
    if (selection?.model) checkModel(ctx, 'import model', selection.model);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let answered = false;
    const answer = (error?: unknown) => { if (answered) return; answered = true; if (error === undefined) resolve(); else reject(error); };
    appImport = {
      choose: async (job, signal) => {
        if (!!selection === !!job) throw new Error(job ? 'Resume or discard the pending import first.' : 'No paused import to resume.');
        return selection ? stageSelection(a.memory, selection, signal) : 'resume';
      },
      // The app follows the run through the status it writes, so the request is answered once it runs.
      follow: (_job, run, signal) => { const running = run(signal); answer(); return running.then(() => true, (error: unknown) => { if (signal.aborted) return false; throw error; }); },
      ended: failure => answer(failure ?? new Error('The import did not start.')),
    };
    pi.sendUserMessage('/optchat import app', { expandPromptTemplates: true });
    return promise;
  };
  const pickModel = async (ctx: ExtensionContext, role: 'compactor' | 'subagent') => {
    const a = required();
    if (ctx.mode !== 'tui') throw new Error('Choosing a model requires interactive Pi or optchat-app.');
    const choice = await showModelPicker(ctx, role, settingsOptions(ctx, a));
    if (choice) ctx.ui.notify(`${role}: ${choice.provider}/${choice.model} (${choice.thinking}); applies to new calls.`, 'info');
  };
  const inspect = async (ctx: ExtensionContext, page: InspectorPage) => {
    if (inspectorController) return;
    const controller = new AbortController();
    try {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error('The inspector requires interactive Pi.');
      if (importing) throw new Error('Close the import dialog before opening the inspector.');
      inspectorController = controller;
      const signal = inspectorController.signal;
      const action = await showInspector(ctx, { profile: a.name, session: ctx.sessionManager.getSessionId(), children: a.children, usage: a.usage, memory: a.memory, page, signal,
        refreshUsage: () => { collectUsage(ctx); try { a.children.collectUsage(); } catch (error) { ctx.ui.notify(`Could not save child usage: ${errorText(error)}`, 'error'); } },
      });
      if (signal.aborted) return;
      if (action === 'model') await pickModel(ctx, 'subagent');
      else if (action) await showAgentView(ctx, { id: action.open, children: a.children, signal });
    } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
    finally { if (inspectorController === controller) inspectorController = undefined; }
  };
  pi.registerShortcut(shortcut, { description: 'Inspect OptChat agents, usage and background activity', handler: ctx => inspect(ctx, 'agents') });
  /** /optchat import, from the terminal or an app: the guards, staging with the old memory closed, the run, then a new session. */
  const openImport = async (ctx: ExtensionCommandContext, start: ImportStart) => {
    const a = required();
    if (!ctx.isIdle() || a.children.active || a.children.remoteActive || a.reports.length) throw new Error('Finish active work and pending reports before importing.');
    importing = true; importController = new AbortController(); let closed = false;
    status(ctx);
    const signal = importController.signal;
    importTask = (async () => {
      let job = pendingImport(a.dir);
      const plan = await start.choose(job, signal);
      if (!plan) return;
      if (plan === 'resume') {
        if (job?.model) checkModel(ctx, 'import model', job.model);
      } else {
        if (plan.model) checkModel(ctx, 'import model', plan.model);
        signal.throwIfAborted();
        flush(); a.inbox.recover(a.memory); await checkpoints; await a.memory.close(); closed = true;
        signal.throwIfAborted();
        job = prepareImport(a.dir, a.memory, plan.entries, plan.mode, plan.skipped, plan.model);
      }
      if (!job) return;
      const model = job.model;
      if (!closed) { await a.memory.close(); closed = true; }
      const compress = createCompressor(ctx.modelRegistry, () => model ?? a.config.compactor, { onUsage: message => {
        a.usage.compression(message, 'import', ctx.sessionManager.getSessionId());
      }, limits: a.dir, accepted: () => a.config.summaryAcceptBytes });
      const completed = await start.follow(job, (signal, progress) => importRun = runImport(a.dir, compress, signal, a.config.jobs, progress), signal);
      ctx.ui.notify(completed ? `Imported ${job.added} messages into ${a.name}. Previous memory retained at ${job.previous === '.' ? a.dir : join(a.dir, job.previous)}.`
        : 'Import paused. Use /optchat import to resume. Other profiles remain available.', 'info');
    })();
    let failure: unknown;
    try { await importTask; } catch (error) { failure = error; }
    finally { importing = false; importTask = undefined; importRun = undefined; importController = undefined; ctx.ui.setWidget('optchat-import', undefined); }
    start.ended?.(failure);
    // The socket awaited each request before this does, so its reply is written before the new session closes the socket.
    await Promise.all([...replying].map(reply => reply.catch(() => {}))); replying.clear();
    if (closed && !stopping) await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(binding, { name: a.name }); } });
    else status(ctx);
    if (failure) throw failure;
  };
  const command = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    if (pi.getFlag('optchat-worker-window') !== undefined || worker || remote && !remote.ended || rpcWindow) { ctx.ui.notify('Manage this profile in its original window. Here use /tell-main or /complete.', 'info'); return; }
    if (importing) throw new Error('Close the import dialog before changing profile settings.');
    let action = args.trim();
    if (!action) {
      const a = active;
      action = await showMenu(ctx, brand, a && { profile: a.name, messages: a.memory.root.length, pending: a.memory.pending,
        compactor: a.config.compactor, agents: a.config.subagent, error: a.memory.lastError }) ?? '';
    }
    if (action === 'import') {
      const a = required();
      if (!ctx.hasUI) throw new Error('/optchat import requires interactive Pi.');
      return openImport(ctx, { follow: (job, run, signal) => showProgress(ctx, job, run, signal), choose: async (job, signal) => {
        if (!job) return chooseImport(ctx, a.name, a.memory, `${a.config.compactor.provider}/${a.config.compactor.model} (${a.config.compactor.thinking})`, signal);
        const selected = await ctx.ui.select(`Paused ${job.mode} import · ${job.added} new messages`, ['Resume import', 'Discard staged import', 'Cancel'], { signal });
        if (selected === 'Discard staged import' && await ctx.ui.confirm('Discard import?', 'Original memory stays unchanged. Staged summaries will be removed.', { signal })) { signal.throwIfAborted(); discardImport(a.dir); }
        return selected === 'Resume import' ? 'resume' : undefined;
      } });
    }
    const named = /^profile\s+(\S+)$/.exec(action)?.[1];
    if (ctx.mode !== 'tui' && (named || action === 'profile')) {
      // RPC and SDK hosts (Pi Web) have no picker and may not support ctx.newSession(), so a still-empty session binds in place.
      const first = `Run /optchat profile ${named ?? '<name>'} as the first message of a new session, or start Pi with --optchat-profile <name>.`;
      if (!named || active || remote || joined || ctx.sessionManager.getEntries().some(e => e.type === 'message' || e.type === 'custom_message')) throw new Error(first);
      // As with a requested profile: one that fails to open blocks prompts instead of running without memory.
      try { await openOrJoin(named, ctx); }
      catch (error) { fault = errorText(error); throw error; }
      pi.appendEntry(binding, { name: named });
      return;
    }
    if (action === 'profile') {
      if (!ctx.isIdle() || active?.children.active) throw new Error('Finish or stop active work before switching profiles.');
      const selected = await chooseProfile(ctx);
      if (!selected || selected === active?.name) return;
      await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(binding, { name: selected }); } });
      return;
    }
    if (action === 'settings') {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error('/optchat settings requires interactive Pi or optchat-app.');
      return showSettings(ctx, settingsOptions(ctx, a));
    }
    if (action === 'model') return pickModel(ctx, 'compactor');
    if (action === 'agents model') return pickModel(ctx, 'subagent');
    if (action === 'agents' || action === 'usage' || action === 'activity') return inspect(ctx, action);
    if (action === 'instructions') {
      const a = required();
      const edited = await ctx.ui.editor(`${a.name} · AGENTS.md`, readInstructions(a.dir));
      if (edited !== undefined) { saveInstructions(a.dir, edited); ctx.ui.notify('Saved. Applies to the next turn and newly spawned agents.', 'info'); }
      return;
    }
    if (action === 'browse') {
      const a = required(), file = exportBrowser(a.memory, a.name, a.dir);
      // explorer.exe exits 1 even when it opened the file, so only its launch failing counts there.
      if (ctx.hasUI) execFile(isWindows ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', [file], error => { if (error && (!isWindows || error.code === 'ENOENT')) ctx.ui.notify(`Open ${file}`, 'info'); });
      ctx.ui.notify(file, 'info'); return;
    }
    if (action) throw new Error('Use /optchat [profile|settings|model|agents|usage|activity|instructions|browse|import].');
  };
  /** A connected window, whether its agent runs in the owner (`remote`) or here (`rpcWindow`). */
  const window = (): { complete(ctx: ExtensionCommandContext): Promise<void>; tell(text: string): Promise<void> } | undefined => rpcWindow ?? remote;
  pi.registerCommand('complete', { description: 'End this connected conversation and hand off to the main agent', handler: async (_args, ctx) => {
    const open = window();
    if (!open) { ctx.ui.notify('/complete is for connected subagent windows.', 'info'); return; }
    try { await open.complete(ctx); } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
  } });
  pi.registerCommand('tell-main', { description: 'Send a message to the main agent from this connected window', handler: async (args, ctx) => {
    const open = window();
    if (!open) { ctx.ui.notify('/tell-main is for connected subagent windows.', 'info'); return; }
    try { await open.tell(args); } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
  } });
  pi.registerCommand('optchat', { description: 'OptChat profiles, settings, models, agents, instructions, memory browser, and imports',
    getArgumentCompletions: prefix => ['profile', 'settings', 'model', 'agents', 'agents model', 'usage', 'activity', 'instructions', 'browse', 'import'].filter(s => s.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => {
      // `/optchat import app` is how an app's request (importFromApp) runs as a command; typed, it finds none waiting.
      const app = args.trim() === 'import app' ? appImport : undefined;
      if (app) appImport = undefined;
      try { await (app ? openImport(ctx, app) : command(args, ctx)); } catch (error) { app?.ended?.(error); ctx.ui.notify(errorText(error), 'error'); }
      finally { app?.ended?.(); } // Answered already, unless it never got as far as running (an early `return`).
    },
  });
}
