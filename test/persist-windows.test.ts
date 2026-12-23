import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, lockProfile, profilePath, profileSocket, saveConfig } from '../src/profiles.ts';
import { endWindow, readRun, readRuns } from '../src/files.ts';
import { connectWindow } from '../src/window-client.ts';
import { ROLE_STATUS, type Role } from '../src/rpc-window.ts';
import { textContent } from '../src/transcript.ts';
import { HANDOFF_REQUEST } from '../src/prompts.ts';
import { fixtureProvider, type Sent } from './fixtures/rpc-provider.ts';
import { removeDir } from './support.ts';

const root = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'oc-pw-') : '/tmp/oc-pw-');
const oldHome = process.env.OPTCHAT_HOME;
process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
process.env.OPTCHAT_HOME = join(root, 'home');
after(() => {
  if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
  removeDir(root);
});

let profiles = 0;
const profile = () => {
  const name = `pw${profiles++}`;
  createProfile(name);
  saveConfig(profilePath(name), {
    ...loadConfig(profilePath(name)),
    compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' },
    subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' },
  });
  return name;
};

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const logged = (name: string) => readdirSync(join(profilePath(name), 'main'))
  .flatMap(file => readFileSync(join(profilePath(name), 'main', file), 'utf8').split('\n').filter(Boolean))
  .map(line => { const entry: unknown = JSON.parse(line); return entry && typeof entry === 'object' && 'text' in entry ? String(entry.text) : ''; });

async function rpc(name: string, options: {
  connect?: string;
  flag?: boolean;
  persist?: boolean;
  sessionFile?: string;
  worker?: string;
  workerWindow?: string;
  hold?: Parameters<typeof fixtureProvider>[1];
} = {}) {
  const dir = mkdtempSync(join(root, 's-'));
  const sent: Sent[] = [], notes: string[] = [], errors: string[] = [], roles: Role[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', fixtureProvider(sent, options.hold));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat],
  });
  await loader.reload();
  const manager = options.sessionFile ? SessionManager.open(options.sessionFile) : SessionManager.create(dir, join(dir, 'sessions'));
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager });
  if (options.workerWindow) session.extensionRunner.setFlagValue('optchat-worker-window', options.workerWindow);
  if (options.worker) session.extensionRunner.setFlagValue('optchat-worker', options.worker);
  if (options.flag ?? true) session.extensionRunner.setFlagValue('optchat-profile', name);
  if (options.connect) session.extensionRunner.setFlagValue('optchat-connect', options.connect);
  if (options.persist) session.extensionRunner.setFlagValue('optchat-persist-window', true);
  const uiContext: ExtensionUIContext = {
    ...session.extensionRunner.getUIContext(),
    notify: message => { notes.push(message); },
    setStatus: (key, text) => { if (key === ROLE_STATUS && text) roles.push(JSON.parse(text) as Role); },
    select: async () => { throw new Error('an RPC session must not ask'); },
  };
  const cancelled = async () => ({ cancelled: true });
  await session.bindExtensions({
    uiContext, mode: 'rpc', onError: error => { errors.push(error.error); },
    commandContextActions: { waitForIdle: () => session.waitForIdle(), newSession: cancelled, fork: cancelled, navigateTree: cancelled, switchSession: cancelled, reload: async () => {} },
  });
  const ask = async (text: string) => {
    const before = session.state.messages.length;
    await session.prompt(text);
    const reply = session.state.messages.slice(before).findLast(m => m.role === 'assistant');
    return reply?.role === 'assistant' ? textContent(reply.content) : undefined;
  };
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); };
  return { ask, close, sent, notes, errors, roles, session, sessionFile: manager.getSessionFile()!, role: () => roles.at(-1) };
}

test('persistent window suspends on clean quit and owner restart, reclaims ID immediately without waking or re-announcing, and /complete still ends it once', async () => {
  const name = profile(), dir = profilePath(name);
  let owner = await rpc(name);
  let win = await rpc(name, { connect: 'join', persist: true });
  try {
    await owner.ask('Project codename is Falcon.');
    assert.equal(await win.ask('What is the codename?'), 'Reply: What is the codename?');
    const firstRole = win.role();
    assert.ok(firstRole?.role === 'window' && firstRole.connected);
    const id = firstRole.id, sessionFile = win.sessionFile;
    await until(() => readFileSync(join(dir, 'pending-reports.json'), 'utf8').includes(`[${id}] User started`));
    await owner.ask('Check announcements.');
    assert.equal(logged(name).filter(text => text.startsWith(`[${id}] User started`)).length, 1);

    // Clean quit of window, then owner restart (with dead PID on disk).
    await win.close();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(readRun(dir, id).state, 'running', 'disconnect suspends instead of handing off');
    assert.equal(readRun(dir, id).handoff, undefined);
    assert.ok(!owner.sent.some(s => s.last.includes('Connected conversation interrupted')));

    await owner.close();
    const recordFile = join(dir, 'runs', `${id}.optchat.json`);
    const onDisk = JSON.parse(readFileSync(recordFile, 'utf8')) as { window: { pid: number } };
    onDisk.window.pid = 2 ** 22 + 99999;
    writeFileSync(recordFile, JSON.stringify(onDisk));
    owner = await rpc(name);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(readRun(dir, id).state, 'running', 'owner restart keeps suspended persistent window active even with dead PID');
    assert.equal(readRun(dir, id).handoff, undefined);

    // Eager reopen on same session file: reclaims ID immediately, does NOT wake idle window or re-announce.
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    const reopened = win.role();
    assert.ok(reopened?.role === 'window' && reopened.id === id && reopened.connected && !reopened.completed, 'reclaimed ID and registered immediately');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(win.sent.length, 0, 'idle reopened window runs no turn');
    assert.ok(!readFileSync(join(dir, 'pending-reports.json'), 'utf8').includes(`[${id}] User started`), 'no duplicate window-opened report');

    // Follow-up continues the same conversation with prior messages in context.
    assert.equal(await win.ask('Still Falcon?'), 'Reply: Still Falcon?');
    assert.ok(win.sent[0].messages.some(m => m.includes('What is the codename?')), 'prior turns stay in context');
    assert.ok(win.sent[0].messages.some(m => m.includes('Still Falcon?')));

    // /complete ends it cleanly; reopening after /complete never resurrects the completed ID.
    await win.ask('/complete');
    await until(() => owner.sent.some(s => s.last.includes(`[${id}] Connected conversation completed.`)));
    assert.equal(readRun(dir, id).state, 'completed');
    await win.close();
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    const afterComplete = win.role();
    assert.ok(afterComplete?.role === 'window' && afterComplete.id !== id && !afterComplete.completed && afterComplete.after !== undefined);
  } finally { await win.close(); await owner.close(); }
});

test('persistent window offline crash queues suspended state without handing off on owner startup', async () => {
  const name = profile(), dir = profilePath(name);
  const seed = await rpc(name);
  await seed.ask('Seed memory.');
  await seed.close();
  // Owner unavailable while window runs its first prompt and closes.
  const unlock = await lockProfile(dir, `${name} · PID 1 · elsewhere`);
  let win = await rpc(name, { persist: true });
  const sessionFile = win.sessionFile;
  await win.ask('Offline work.');
  const id = win.role()?.role === 'window' ? (win.role() as Extract<Role, { role: 'window' }>).id : '';
  await win.close();
  await unlock();

  // Simulate process death in remote-windows queue entry.
  const queueFile = join(dir, 'remote-windows', `${id}.json`);
  assert.ok(existsSync(queueFile));
  const queued = JSON.parse(readFileSync(queueFile, 'utf8')) as { pid: number; persistent?: boolean; reason?: string };
  assert.equal(queued.persistent, true);
  assert.equal(queued.reason, undefined);
  queued.pid = 2 ** 22 + 88888;
  writeFileSync(queueFile, JSON.stringify(queued));

  const owner = await rpc(name);
  try {
    await until(() => !existsSync(queueFile));
    const saved = readRun(dir, id);
    assert.equal(saved.state, 'running', 'recoverHandoffs adopts suspended persistent window instead of ending it');
    assert.equal(saved.handoff, undefined);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.ok(!owner.sent.some(s => s.last.includes('Connected conversation interrupted')));

    // Reopen reclaims same ID cleanly.
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    assert.equal(win.role()?.role === 'window' && (win.role() as Extract<Role, { role: 'window' }>).id, id);
    assert.equal(win.sent.length, 0);
  } finally { await win.close(); await owner.close(); }
});

test('subagent reports arriving while a persistent window is suspended are held durably and delivered on reconnect', async () => {
  const name = profile(), dir = profilePath(name);
  const held1 = Promise.withResolvers<string>(), held2 = Promise.withResolvers<string>();
  let owner = await rpc(name, {
    hold: request => request.endsWith('first child') ? held1.promise : request.endsWith('second child') ? held2.promise : undefined,
  });
  let win = await rpc(name, { connect: 'join', persist: true });
  const spawn = (task: string) => `CALL spawn ${JSON.stringify({ tasks: [{ task }] })}`;
  try {
    await win.ask(spawn('first child'));
    await win.ask(spawn('second child'));
    const id = (win.role() as Extract<Role, { role: 'window' }>).id, sessionFile = win.sessionFile;
    const child1 = readRuns(dir).find(r => r.task === 'first child')!.id;
    const child2 = readRuns(dir).find(r => r.task === 'second child')!.id;

    // Suspend window while both subagents are still running.
    await win.close();
    await new Promise(resolve => setTimeout(resolve, 100));

    // Both subagents finish while window is suspended.
    held1.resolve('alpha result');
    await until(() => (readRun(dir, id).queuedReports?.length ?? 0) === 1);
    held2.resolve('beta result');
    await until(() => (readRun(dir, id).queuedReports?.length ?? 0) === 2);
    assert.ok(!owner.sent.some(s => s.last.includes('alpha result') || s.last.includes('beta result')), 'reports held for window, not misrouted to Main');

    // Owner restarts before window comes back: queuedReports survive on disk.
    await owner.close();
    owner = await rpc(name);
    assert.equal(readRun(dir, id).queuedReports?.length, 2);

    // Reopen window: registers immediately and receives both held reports coalesced in FIFO order in a single turn.
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    await until(() => win.sent.some(s => s.last.includes('alpha result') && s.last.includes('beta result')));
    const combined = win.sent.find(s => s.last.includes('alpha result'))!.last;
    assert.ok(combined.indexOf(`[${child1}]`) < combined.indexOf(`[${child2}]`), 'FIFO order preserved');
    await until(() => readRun(dir, id).queuedReports === undefined && !win.session.isStreaming);
    assert.equal(win.sent.length, 1, 'held reports coalesce into a single turn');

    // Restarting again once idle wakes nothing.
    await win.close();
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(win.sent.length, 0, 'no wakeup once queued reports are drained');
  } finally { held1.resolve('done'); held2.resolve('done'); await win.close(); await owner.close(); }
});

test('explicit endWindow ends a suspended window with held reports and live children, and prevents resurrection', async () => {
  const name = profile(), dir = profilePath(name);
  const finishedWhileSuspended = Promise.withResolvers<string>(), stillRunning = Promise.withResolvers<string>();
  const owner = await rpc(name, {
    hold: request => request.endsWith('finishes offline') ? finishedWhileSuspended.promise
      : request.endsWith('keeps running') ? stillRunning.promise : undefined,
  });
  let win = await rpc(name, { connect: 'join', persist: true });
  const spawn = (task: string) => `CALL spawn ${JSON.stringify({ tasks: [{ task }] })}`;
  try {
    await win.ask(spawn('finishes offline'));
    await win.ask(spawn('keeps running'));
    const id = (win.role() as Extract<Role, { role: 'window' }>).id, sessionFile = win.sessionFile;
    const runningId = readRuns(dir).find(r => r.task === 'keeps running')!.id;

    // Suspend window; first child finishes while suspended.
    await win.close();
    finishedWhileSuspended.resolve('held finding 42');
    await until(() => (readRun(dir, id).queuedReports?.length ?? 0) === 1);

    // Explicit end while suspended (plus idempotent repeat and no-op for unknown ID).
    await endWindow(dir, id);
    await endWindow(dir, id);
    await endWindow(dir, 'deadbeef');

    assert.equal(readRun(dir, id).state, 'interrupted');
    assert.equal(readRun(dir, id).queuedReports, undefined);
    assert.equal(readRun(dir, runningId).parentId, undefined, 'running child transferred to Main');
    assert.equal(readRun(dir, runningId).inheritedFrom, id);
    await until(() => owner.sent.some(s => s.last.includes(`[${id}] Connected conversation interrupted`) && s.last.includes('held finding 42')));

    // Transferred child finishes and reports to Main.
    stillRunning.resolve('late child output');
    await until(() => owner.sent.some(s => s.last.includes(`[${runningId}]`) && s.last.includes('late child output')));

    // Reopening the old session file never resurrects the ended ID, even if an entry has a far-future timestamp.
    const lines = readFileSync(sessionFile, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const future = Date.now() + 86_400_000;
    const lastEntry = lines.at(-1)!;
    lastEntry.timestamp = new Date(future).toISOString();
    if (lastEntry.message && typeof lastEntry.message === 'object') (lastEntry.message as Record<string, unknown>).timestamp = future;
    writeFileSync(sessionFile, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    const began = Date.now();
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    assert.ok(Date.now() - began < 5000, 'reopen must not spin on future timestamps');
    const fresh = win.role();
    assert.ok(fresh?.role === 'window' && fresh.id !== id && fresh.after !== undefined);
    // Starting a new conversation in the same session persists `after` across its own suspend/reopen without leaking old messages.
    const secondId = fresh.id, secondAfter = fresh.after;
    assert.equal(await win.ask('Fresh chapter'), 'Reply: Fresh chapter');
    await win.close();
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    const reclaimed = win.role();
    assert.ok(reclaimed?.role === 'window' && reclaimed.id === secondId && reclaimed.after === secondAfter, 'after survives reopen');
    assert.equal(await win.ask('Chapter follow-up'), 'Reply: Chapter follow-up');
    const ownMessages = win.sent[0].messages.filter(m => !m.includes('<chat>'));
    assert.ok(!ownMessages.some(m => m.includes('finishes offline') || m.includes('keeps running')), 'prior ended conversation stays excluded');
    assert.equal(readRun(dir, secondId).window?.after, secondAfter, 'owner kept restored after boundary');
  } finally { finishedWhileSuspended.resolve('done'); stillRunning.resolve('done'); await win.close(); await owner.close(); }
});

test('explicit endWindow also works while a persistent window is currently live without double-handoff', async () => {
  const name = profile(), dir = profilePath(name);
  const childHeld = Promise.withResolvers<string>();
  const owner = await rpc(name, { hold: request => request.endsWith('live child') ? childHeld.promise : undefined });
  const win = await rpc(name, { connect: 'join', persist: true });
  try {
    await win.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'live child' }] })}`);
    const id = (win.role() as Extract<Role, { role: 'window' }>).id;
    const childId = readRuns(dir).find(r => r.task === 'live child')!.id;

    await endWindow(dir, id);
    await until(() => win.role()?.role === 'window' && (win.role() as Extract<Role, { role: 'window' }>).completed === true);
    assert.equal(readRun(dir, childId).parentId, undefined, 'child transferred to Main');
    const sessionFile = win.sessionFile;
    await win.close();
    await until(() => owner.sent.some(s => s.last.includes(`[${id}] Connected conversation interrupted`)));
    await new Promise(resolve => setTimeout(resolve, 200));
    const handoffs = logged(name).filter(text => text.startsWith(`[${id}] Connected conversation`));
    assert.equal(handoffs.length, 1, 'ended once, never double-handed off');
    assert.ok(readFileSync(sessionFile, 'utf8').includes('"customType":"optchat-window-completed"'), 'finished event appends COMPLETED_TYPE');
  } finally { childHeld.resolve('done'); await win.close(); await owner.close(); }
});

test('explicit end during a live /complete preserves the handoff being written', async () => {
  const name = profile(), dir = profilePath(name);
  const handoff = Promise.withResolvers<string>();
  const owner = await rpc(name);
  const win = await rpc(name, { connect: 'join', persist: true, hold: request => request.startsWith(HANDOFF_REQUEST) ? handoff.promise : undefined });
  try {
    await win.ask('Write a handoff.');
    const id = (win.role() as Extract<Role, { role: 'window' }>).id;
    const completing = win.ask('/complete');
    await until(() => win.sent.some(s => s.last.startsWith(HANDOFF_REQUEST)));
    await endWindow(dir, id);
    handoff.resolve('Written before removal');
    await completing;
    await until(() => owner.sent.some(s => s.last.includes(`[${id}] Connected conversation completed.`) && s.last.includes('Written before removal')));
    assert.equal(readRun(dir, id).state, 'completed');
  } finally { handoff.resolve('done'); await win.close(); await owner.close(); }
});

test('quitting a persistent window during /complete with a child running ends it instead of suspending and never resurrects its ID', async () => {
  const name = profile(), dir = profilePath(name);
  const childHeld = Promise.withResolvers<string>();
  const handoffHeld = Promise.withResolvers<string>();
  const owner = await rpc(name, { hold: request => request.endsWith('completing child') ? childHeld.promise : undefined });
  let win = await rpc(name, {
    connect: 'join', persist: true,
    hold: request => request.startsWith(HANDOFF_REQUEST) ? handoffHeld.promise : undefined,
  });
  try {
    await win.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'completing child' }] })}`);
    const id = (win.role() as Extract<Role, { role: 'window' }>).id, sessionFile = win.sessionFile;
    const childId = readRuns(dir).find(r => r.task === 'completing child')!.id;

    // Start /complete; wait until writeHandoff is in flight (owner already marked completing and transferred child).
    const completing = win.ask('/complete');
    await until(() => win.sent.some(s => s.last.startsWith(HANDOFF_REQUEST)));
    assert.equal(readRun(dir, id).window?.completing, true);
    assert.equal(readRun(dir, childId).parentId, undefined, 'child already transferred on completing');

    // Quit mid-/complete (before COMPLETED_TYPE is ever written).
    const closing = win.close();
    handoffHeld.resolve('late aborted handoff');
    await Promise.all([closing, completing]);

    // Owner ends it (does NOT suspend!), delivers interrupted handoff, and routes child report to Main.
    await until(() => readRun(dir, id).state === 'interrupted');
    await until(() => owner.sent.some(s => s.last.includes(`[${id}] Connected conversation interrupted`)));
    childHeld.resolve('child after abort');
    await until(() => owner.sent.some(s => s.last.includes(`[${childId}]`) && s.last.includes('child after abort')));

    // Reopening the session file MUST NOT resurrect `id` even though COMPLETED_TYPE was never written.
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    const reopened = win.role();
    assert.ok(reopened?.role === 'window' && reopened.id !== id && reopened.after !== undefined, 'fresh ID, old messages excluded');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(logged(name).filter(text => text.startsWith(`[${id}] Connected conversation`)).length, 1, 'no double handoff');
  } finally { childHeld.resolve('done'); handoffHeld.resolve('done'); await win.close(); await owner.close(); }
});

test('a persistent window is notified about a cut-off child once across multiple restarts and transfers it on explicit end', async () => {
  const name = profile(), dir = profilePath(name);
  const childHeld = Promise.withResolvers<string>();
  let owner = await rpc(name, { hold: request => request.endsWith('interrupted child') ? childHeld.promise : undefined });
  let win = await rpc(name, { connect: 'join', persist: true });
  try {
    await win.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'interrupted child' }] })}`);
    const id = (win.role() as Extract<Role, { role: 'window' }>).id, sessionFile = win.sessionFile;
    const childId = readRuns(dir).find(r => r.task === 'interrupted child')!.id;
    await until(() => owner.sent.some(s => s.last.endsWith('interrupted child')));

    // Quit both window and owner while child is running.
    await win.close();
    await owner.close();
    childHeld.resolve('done');

    // Restart owner + window: window hears about cut-off child once.
    owner = await rpc(name);
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    await until(() => win.sent.some(s => s.last.includes(`subagents ${childId} were working`)) && !win.session.isStreaming);
    assert.equal(readRun(dir, childId).cutOff, true, 'cutOff stays true for transfer on end');
    assert.equal(readRun(dir, childId).cutOffNotified, true);

    // Quit and restart a second time without resuming child: idle window is NOT woken again.
    await win.close();
    await owner.close();
    owner = await rpc(name);
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(win.sent.length, 0, 'not notified a second time for the same cut-off child');

    // Explicit end transfers the cut-off child to Main.
    await win.close();
    await endWindow(dir, id);
    assert.equal(readRun(dir, childId).parentId, undefined);
    assert.equal(readRun(dir, childId).inheritedFrom, id);
    await until(() => owner.sent.some(s => s.last.includes(`[${id}] Connected conversation interrupted`) && s.last.includes(`${childId} (cut off; tell resumes it)`)));
  } finally { childHeld.resolve('done'); await win.close(); await owner.close(); }
});

test('remote worker persistent window survives Pi and worker restarts, receives queued reports, and ends cleanly via endWindow', async () => {
  const name = profile(), dir = profilePath(name), workspace = mkdtempSync(join(root, 'w-'));
  const workerChild = Promise.withResolvers<string>();
  const owner = await rpc(name);
  let worker = await rpc('', { flag: false, worker: workspace, hold: request => request.endsWith('remote task') ? workerChild.promise : undefined });
  const link = () => {
    const a = createConnection(profileSocket(dir, 'remote')), b = createConnection(profileSocket(workspace, 'remote'));
    a.write('{"kind":"link","machine":"lab"}\n');
    a.pipe(b).pipe(a);
    return () => { a.destroy(); b.destroy(); };
  };
  let unlink = link();
  let remoteWin: Awaited<ReturnType<typeof rpc>> | undefined;
  try {
    await until(() => existsSync(join(workspace, 'context.json')));
    remoteWin = await rpc(name, { workerWindow: workspace, persist: true });
    const sessionFile = remoteWin.sessionFile;
    await remoteWin.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'remote task' }] })}`);
    const id = (remoteWin.role() as Extract<Role, { role: 'window' }>).id;
    const childId = readRuns(workspace).find(r => r.task === 'remote task')!.id;

    // Suspend remote window; its worker subagent finishes while the window is down.
    await remoteWin.close();
    workerChild.resolve('remote result 99');
    await until(() => (readRun(workspace, id).queuedReports?.length ?? 0) === 1);
    assert.ok(!owner.sent.some(s => s.last.includes('remote result 99')), 'held on worker, not sent to Main');
    assert.ok(!owner.sent.some(s => s.last.includes('Connected conversation interrupted')));

    // Restart worker too: suspended window & its queued report survive on disk.
    unlink();
    await worker.close();
    worker = await rpc('', { flag: false, worker: workspace });
    unlink = link();
    await until(() => readRun(workspace, id).state === 'running');
    assert.equal(readRun(workspace, id).queuedReports?.length, 1);

    // Reopen remote window: reclaims ID, registers immediately, receives queued report.
    remoteWin = await rpc(name, { workerWindow: workspace, persist: true, sessionFile });
    assert.equal((remoteWin.role() as Extract<Role, { role: 'window' }>).id, id);
    await until(() => remoteWin!.sent.some(s => s.last.includes(`[${childId}]`) && s.last.includes('remote result 99')));
    await until(() => readRun(workspace, id).queuedReports === undefined && !remoteWin!.session.isStreaming);

    // Calling endWindow on Home with a remote machine's projected window ID is refused (requireLocal).
    await until(() => existsSync(join(dir, 'runs', 'remote', `${id}.optchat.json`)));
    await assert.rejects(() => endWindow(dir, id), /runs on lab and cannot be managed locally/);
    assert.equal(readRun(workspace, id).state, 'running', 'worker window untouched by rejected Home endWindow');

    // Suspend then explicitly end on the worker: handoff reaches Home/Main.
    await remoteWin.close();
    await endWindow(workspace, id);
    await until(() => owner.sent.some(s => s.last.includes(`[${id}] Connected conversation interrupted`)));
  } finally {
    workerChild.resolve('done');
    unlink();
    await remoteWin?.close();
    await worker.close();
    await owner.close();
  }
});

test('local persistent window receives a remote machine subagent report that arrives on Home while suspended', async () => {
  const name = profile(), dir = profilePath(name), workspace = mkdtempSync(join(root, 'hw-'));
  const remoteChild = Promise.withResolvers<string>();
  const owner = await rpc(name);
  const worker = await rpc('', { flag: false, worker: workspace, hold: request => request.endsWith('lab job') ? remoteChild.promise : undefined });
  const catalog = createConnection(profileSocket(dir, 'remote'));
  const home = createConnection(profileSocket(dir, 'remote')), sat = createConnection(profileSocket(workspace, 'remote'));
  let win: Awaited<ReturnType<typeof rpc>> | undefined;
  try {
    catalog.write('{"kind":"machines","machines":["lab"]}\n');
    home.write('{"kind":"link","machine":"lab"}\n');
    home.pipe(sat).pipe(home);
    await until(() => existsSync(join(workspace, 'context.json')));

    win = await rpc(name, { connect: 'join', persist: true });
    const sessionFile = win.sessionFile;
    await win.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'lab job' }], machine: 'lab' })}`);
    const id = (win.role() as Extract<Role, { role: 'window' }>).id;
    const childId = readRuns(workspace).find(r => r.task === 'lab job')!.id;

    // Suspend local window while remote subagent is running on lab.
    await win.close();
    remoteChild.resolve('lab output 77');
    await until(() => (readRun(dir, id).queuedReports?.length ?? 0) === 1);
    assert.ok(!owner.sent.some(s => s.last.includes('lab output 77')), 'remote report queued for suspended local window');

    // Reopen local window: receives the remote report immediately.
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    assert.equal((win.role() as Extract<Role, { role: 'window' }>).id, id);
    await until(() => win!.sent.some(s => s.last.includes(`[${childId}]`) && s.last.includes('lab output 77')));
  } finally {
    remoteChild.resolve('done');
    catalog.destroy(); home.destroy(); sat.destroy();
    await win?.close();
    await worker.close();
    await owner.close();
  }
});

test('abrupt socket drop (SIGKILL) suspends a persistent window without suspend frame, while offline crash mid-/complete ends it', async () => {
  const name = profile(), dir = profilePath(name);
  const held = Promise.withResolvers<string>();
  const owner = await rpc(name, { hold: request => request.endsWith('after crash') ? held.promise : undefined });
  let win = await rpc(name, { connect: 'join', persist: true });
  try {
    await win.ask('Initial turn.');
    const id = (win.role() as Extract<Role, { role: 'window' }>).id, sessionFile = win.sessionFile;
    await win.close();

    // Connect a second socket as the same persistent window, spawn a child, then abruptly destroy the socket (no 'suspend' frame).
    const raw = await connectWindow(dir, () => {}, () => {});
    await raw.request('register', JSON.stringify({
      id, task: 'Initial turn.', cwd: root, model: 'fixture/fixture', thinking: 'off', pid: process.pid, session: sessionFile, receives: true, persistent: true,
    }));
    await raw.request('spawn', JSON.stringify([{ task: 'after crash' }]), root);
    raw.close();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(readRun(dir, id).state, 'running', 'abrupt drop suspends instead of handing off');
    assert.equal(readRun(dir, id).handoff, undefined);

    held.resolve('crash survivor report');
    await until(() => (readRun(dir, id).queuedReports?.length ?? 0) === 1);
    win = await rpc(name, { connect: 'join', persist: true, sessionFile });
    await until(() => win.sent.some(s => s.last.includes('crash survivor report')));
  } finally { held.resolve('done'); await win.close(); await owner.close(); }

  // Offline crash during /complete: queue entry has persistent:true + completing:true + dead PID -> recoverHandoffs ends it.
  const name2 = profile(), dir2 = profilePath(name2);
  const seed = await rpc(name2);
  await seed.ask('Seed.');
  await seed.close();
  const unlock = await lockProfile(dir2, `${name2} · PID 1 · elsewhere`);
  const handoffHeld = Promise.withResolvers<string>();
  const w2 = await rpc(name2, { persist: true, hold: request => request.startsWith(HANDOFF_REQUEST) ? handoffHeld.promise : undefined });
  await w2.ask('Offline work.');
  const id2 = (w2.role() as Extract<Role, { role: 'window' }>).id;
  const completing = w2.ask('/complete');
  await until(() => w2.sent.some(s => s.last.startsWith(HANDOFF_REQUEST)));
  const qFile = join(dir2, 'remote-windows', `${id2}.json`);
  const queued = JSON.parse(readFileSync(qFile, 'utf8')) as { pid: number; completing?: boolean; persistent?: boolean };
  // Capture the exact on-disk queue state mid-/complete (persistent:true, completing:true, no reason),
  // shut down the in-process test session cleanly to clear its timer, then restore that snapshot with a dead PID (simulating SIGKILL).
  assert.equal(queued.persistent, true);
  assert.equal(queued.completing, true);
  assert.equal('reason' in queued, false);
  handoffHeld.resolve('unused');
  await w2.close();
  await completing.catch(() => {});
  queued.pid = 2 ** 22 + 77777;
  writeFileSync(qFile, JSON.stringify(queued));
  await unlock();

  const owner2 = await rpc(name2);
  try {
    await until(() => owner2.sent.some(s => s.last.includes(`[${id2}] Connected conversation interrupted`)));
    assert.equal(readRun(dir2, id2).state, 'interrupted');
  } finally { await owner2.close(); }
});

test('recoverHandoffs skips a live window still writing its offline /complete handoff, and endWindow preserves a queued offline /complete', async () => {
  // 1. Live window mid-/complete while owner starts up: recoverHandoffs must NOT prematurely kill it as disconnected.
  const name = profile(), dir = profilePath(name);
  const seed = await rpc(name);
  await seed.ask('Seed.');
  await seed.close();

  const unlock = await lockProfile(dir, `${name} · PID 1 · elsewhere`);
  const handoffHeld = Promise.withResolvers<string>();
  const win = await rpc(name, { persist: true, hold: request => request.startsWith(HANDOFF_REQUEST) ? handoffHeld.promise : undefined });
  let owner: Awaited<ReturnType<typeof rpc>> | undefined;
  try {
    await win.ask('Live offline complete.');
    const id = (win.role() as Extract<Role, { role: 'window' }>).id;
    const completing = win.ask('/complete');
    await until(() => win.sent.some(s => s.last.startsWith(HANDOFF_REQUEST)));
    await unlock();

    // Owner starts while `win` (process.pid, alive!) is still mid-/complete with completing:true in remote-windows/.
    owner = await rpc(name);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.ok(!owner.sent.some(s => s.last.includes('Connected conversation interrupted')), 'live mid-/complete window was not killed on owner startup');

    // Window finishes writing its own /complete handoff and delivers it cleanly.
    handoffHeld.resolve('Offline handoff written cleanly');
    await completing;
    await until(() => owner!.sent.some(s => s.last.includes(`[${id}] Connected conversation completed.`) && s.last.includes('Offline handoff written cleanly')));
    assert.equal(readRun(dir, id).state, 'completed');
  } finally { handoffHeld.resolve('done'); await win.close(); await owner?.close(); }

  // 2. Existing registered window queues an offline /complete handoff; calling endWindow preserves that handoff instead of discarding it.
  const name2 = profile(), dir2 = profilePath(name2);
  let owner2 = await rpc(name2);
  const w2 = await rpc(name2, { connect: 'join', persist: true });
  try {
    await w2.ask('Registered then offline complete.');
    const id2 = (w2.role() as Extract<Role, { role: 'window' }>).id;
    const savedRun = readRun(dir2, id2);
    await w2.close();
    // Simulate offline /complete queued on disk before endWindow runs on the already-known run.
    const queueDir = join(dir2, 'remote-windows');
    mkdirSync(queueDir, { recursive: true });
    writeFileSync(join(queueDir, `${id2}.json`), JSON.stringify({
      id: id2, task: savedRun.task, cwd: savedRun.cwd, model: savedRun.model, thinking: savedRun.thinking,
      pid: process.pid, session: savedRun.window?.session, persistent: true, reason: 'complete', text: 'Preserved offline summary',
    }));
    await endWindow(dir2, id2);
    await until(() => owner2.sent.some(s => s.last.includes(`[${id2}] Connected conversation completed.`) && s.last.includes('Preserved offline summary')));
    assert.equal(readRun(dir2, id2).state, 'completed');
  } finally { await w2.close(); await owner2.close(); }
});
