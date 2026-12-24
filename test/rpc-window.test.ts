import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getCurrentSystemPrompt, getCurrentTools, type SystemMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { Children } from '../src/agents.ts';
import { Memory } from '../src/memory.ts';
import { serveWindows } from '../src/window-bridge.ts';
import { fakeDriver, probeDriver } from './fixtures/cua.ts';
import { record } from '../src/core/cache.ts';
import { serveWorker } from '../src/remote/worker.ts';
import { RemoteHome, serveHome } from '../src/remote/home.ts';
import { createProfile, loadConfig, lockProfile, profilePath, profileSocket, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { ROLE_STATUS, type Role } from '../src/rpc-window.ts';
import { fixtureProvider, type Sent } from './fixtures/rpc-provider.ts';
import { connectWindow, updateConfig, wire, type WindowEvent } from '../src/window-client.ts';
import { removeDir } from './support.ts';
import { applyMemoryDelta, memoryDelta, memoryManifest, generateWindowTitle, readRun, readRuns, readUsage } from '../src/files.ts';
import { HANDOFF_REQUEST } from '../src/prompts.ts';

// Short paths: the profile's sockets have a ~103-byte limit on macOS.
const root = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'oc-rpcw-') : '/tmp/oc-rpcw-');
const oldHome = process.env.OPTCHAT_HOME;
process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
process.env.OPTCHAT_HOME = join(root, 'home');
after(() => {
  if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
  removeDir(root);
});
let profiles = 0;
const profile = () => {
  const name = `p${profiles++}`;
  createProfile(name);
  saveConfig(profilePath(name), { ...loadConfig(profilePath(name)), compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' }, subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
  return name;
};
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
/** Memory as the files have it, so a test can tell who wrote what. */
const logged = (name: string) => readdirSync(join(profilePath(name), 'main')).flatMap(file => readFileSync(join(profilePath(name), 'main', file), 'utf8').split('\n').filter(Boolean))
  .map(line => { const entry: unknown = JSON.parse(line); return entry && typeof entry === 'object' && 'text' in entry ? String(entry.text) : ''; });

/** An RPC session on `profile`, as a host like T3 Code starts one per thread. */
async function rpc(name: string, connect?: string, mode: 'rpc' | 'json' = 'rpc', flag = mode === 'rpc', hold?: Parameters<typeof fixtureProvider>[1], flags: { windowTools?: ExtensionUIContext['input']; worker?: string; workerWindow?: string; sessionFile?: string; tools?: string[]; excludeTools?: string[] } = {}) {
  const dir = mkdtempSync(join(root, 's-'));
  const sent: Sent[] = [], notes: string[] = [], errors: string[] = [], roles: Role[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', fixtureProvider(sent, hold));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
    appendSystemPrompt: flags.windowTools ? ['OptChat desktop: window tools v1.'] : [],
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
  await loader.reload();
  const manager = flags.sessionFile ? SessionManager.open(flags.sessionFile) : SessionManager.create(dir, join(dir, 'sessions'));
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager,
    tools: flags.tools, excludeTools: flags.excludeTools });
  if (flags.workerWindow) session.extensionRunner.setFlagValue('optchat-worker-window', flags.workerWindow);
  if (flags.worker) session.extensionRunner.setFlagValue('optchat-worker', flags.worker);
  if (flag) session.extensionRunner.setFlagValue('optchat-profile', name);
  if (connect) session.extensionRunner.setFlagValue('optchat-connect', connect);
  const uiContext: ExtensionUIContext = { ...session.extensionRunner.getUIContext(), notify: message => { notes.push(message); },
    setStatus: (key, text) => { if (key === ROLE_STATUS && text) roles.push(JSON.parse(text) as Role); },
    ...flags.windowTools && { input: flags.windowTools },
    select: async () => { throw new Error('an RPC session must not ask'); } };
  // As Pi's RPC mode binds them: /complete waits for the handoff turn with waitForIdle.
  const cancelled = async () => ({ cancelled: true });
  await session.bindExtensions({ uiContext, mode, onError: error => { errors.push(error.error); },
    commandContextActions: { waitForIdle: () => session.waitForIdle(), newSession: cancelled, fork: cancelled, navigateTree: cancelled, switchSession: cancelled, reload: async () => {} } });
  const ask = async (text: string) => {
    const before = session.state.messages.length;
    await session.prompt(text);
    const reply = session.state.messages.slice(before).findLast(m => m.role === 'assistant');
    return reply?.role === 'assistant' ? textContent(reply.content) : undefined;
  };
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); };
  return { ask, close, sent, notes, errors, roles, session, role: () => roles.at(-1) };
}

/** The window's `after` is where its conversation starts: a host that shows messages from it shows what the agent read, then its reply. */
function assertBoundary(window: Awaited<ReturnType<typeof rpc>>) {
  const role = window.role(), marker = window.session.sessionManager.getBranch().findLast(e => e.type === 'custom' && e.customType === 'optchat-window-completed');
  assert.ok(role?.role === 'window' && marker && role.after === Date.parse(marker.timestamp), 'the boundary is the completion marker');
  const shown = window.session.messages.filter(m => m.timestamp >= role.after!);
  assert.deepEqual(shown.map(m => m.role), ['user', 'assistant'], 'from it on: the request the agent read, and its reply');
}

test('an RPC session on a busy profile joins as a connected window: its own agent answers with the view, memory stays the owner\'s, and /complete hands off', async () => {
  const name = profile(), owner = await rpc(name);
  const window = await rpc(name);
  try {
    assert.deepEqual(owner.role(), { role: 'owner', profile: name });
    assert.ok(!owner.notes.some(note => note.includes(' messages\nCompactor:')), 'no start banner for an RPC host, which shows the profile itself');
    await owner.ask('The colour is teal.');
    const id = window.role()?.role === 'window' ? window.role() : undefined;
    assert.deepEqual({ ...id, id: undefined }, { role: 'window', profile: name, id: undefined, connected: true, completed: false });
    assert.deepEqual(window.errors, []);
    // Opening a window sends the main agent nothing: only its first message does, as in a terminal window.
    const calls = owner.sent.length;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(owner.sent.length, calls, 'a window that never prompts costs the main agent no turn');
    assert.ok(!existsSync(join(profilePath(name), 'runs')) || readdirSync(join(profilePath(name), 'runs')).length === 0, 'and is no run yet');

    assert.equal(await window.ask('What colour?'), 'Reply: What colour?', 'the window\'s own Pi answers');
    const [request] = window.sent;
    assert.match(request.system, /You are a connected window of OptChat/);
    assert.match(request.messages.join('\n'), /The colour is teal\./, 'the view, read from disk, comes with the request');
    assert.ok(window.session.getActiveToolNames().includes('spawn'), 'a window delegates through the owner');
    assert.ok(window.session.getActiveToolNames().includes('zoom'));
    // The owner's agent is told about the window on its next turn, without a turn of its own; that changes the view.
    const pending = () => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8');
    await until(() => pending().includes('User started a connected conversation') || owner.sent.length > calls);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(owner.sent.length, calls, 'a window\'s first message wakes no main agent turn');
    await owner.ask('Anything new?');
    const main = owner.sent.find(s => s.messages.at(-1)?.includes('[OptChat status]'))!;
    assert.match(main.messages.join('\n'), /User started a connected conversation/);
    assert.match(main.messages.at(-1)!, /Open connected windows: \w+ .*What colour/);
    assert.ok(!logged(name).some(text => text.includes('[OptChat status]')));
    assert.equal(logged(name).filter(text => /^\[\w+\] User started a connected conversation/.test(text)).length, 1, 'logged once');
    await window.ask('And the size?');
    const moved = window.sent[1].messages, at = moved.findIndex(m => m.includes('<chat>'));
    assert.ok(at > 0 && moved[at].includes('And the size?'), 'a changed view moves to the newest request');
    assert.match(moved[at], /User started a connected conversation/);
    await window.ask('And the shape?');
    assert.equal(window.sent[2].messages.findIndex(m => m.includes('<chat>')), at, 'an unchanged view stays where it was, so the rest is read from the cache');
    assert.equal(window.sent[2].messages[at], moved[at]);
    assert.ok(!logged(name).some(text => text.includes('What colour?') && !text.includes('User started')), 'the window\'s conversation is not in memory');

    await window.ask('/complete');
    const record = readdirSync(join(profilePath(name), 'runs')).filter(f => f.endsWith('.optchat.json'))
      .map(f => JSON.parse(readFileSync(join(profilePath(name), 'runs', f), 'utf8')) as { id: string; state: string; sessionFile?: string; handoff?: { delivered?: boolean } });
    assert.equal(record.length, 1);
    const role = window.role();
    assert.equal(role?.role === 'window' && role.id, record[0].id);
    await until(() => owner.sent.some(s => s.last.includes('Connected conversation completed.')));
    const handoff = owner.sent.find(s => s.last.includes('Connected conversation completed.'))!;
    assert.doesNotMatch(handoff.messages.at(-1)!, /Open connected windows/);
    const report = handoff.last;
    assert.match(report, /Handoff: the user asked about the colour/, 'the window wrote the handoff itself');
    const asked = window.session.sessionManager.getEntries().filter(e => e.type === 'custom_message' && e.customType === 'optchat-handoff-request');
    assert.equal(asked.length, 1, 'the handoff request is OptChat\'s own message, not a user message');
    assert.ok(asked.every(e => e.type === 'custom_message' && !e.display), 'hosts don\'t show it as the user\'s');
    assert.equal(record[0].state, 'completed');
    assert.ok(record[0].sessionFile && existsSync(record[0].sessionFile), 'the owner keeps a copy of the window\'s transcript');
    const done = window.role();
    assert.equal(done?.role === 'window' && done.completed, true);
    assert.ok(!window.roles.some(r => r.role === 'window' && r.after !== undefined), 'no boundary before one is set');

    // A host that keeps prompting gets a new connected conversation in the same session, not a hang.
    assert.equal(await window.ask('Next topic?'), 'Reply: Next topic?');
    const next = window.role();
    assert.ok(next?.role === 'window' && next.id !== record[0].id && !next.completed, 'a new window, announced to the host');
    assert.equal(window.sent.at(-1)!.messages.length, 1, 'only its own request: the completed conversation is not in its context');
    assert.match(window.sent.at(-1)!.system, /You are a connected window of OptChat/, 'with its system prompt still in front');
    assert.match(window.sent.at(-1)!.messages[0], /<chat>/, 'and the view on its request');
    assert.deepEqual(window.errors, []);
    assertBoundary(window);
    await until(() => pending().includes(`[${next.id}] User started a connected conversation`));
    // Closed without /complete: the compactor gets this conversation's transcript only, not the completed one before it.
    await window.close();
    await until(() => owner.sent.some(s => s.last.includes(`[${next.id}] Connected conversation interrupted`)));
    const summarized = owner.sent.find(s => s.system.includes('handoff') && s.last.includes('Next topic?'))?.last ?? '';
    assert.ok(summarized && !summarized.includes('What colour?'), 'only its own conversation is summarized');
    // Ended before the main agent took a turn: its handoff starts that turn, and the start Pi held for it still comes first.
    await until(() => !owner.session.isStreaming && logged(name).some(text => text.startsWith(`[${next.id}] Connected conversation interrupted`)));
    assert.deepEqual(logged(name).filter(text => text.startsWith(`[${next.id}]`)).map(text => text.split(' ')[1]), ['User', 'Connected'], 'memory has the start, then the handoff');
    const turn = owner.sent.find(s => !s.last.startsWith('Compaction:') && s.messages.some(m => m.includes(`[${next.id}] User started`)))!;
    assert.match(turn.last, /Connected conversation interrupted/, 'and the model reads the handoff last');
  } finally { await window.close(); await owner.close(); }
});

test('title requests run beside a live window, then read only its own conversation across /complete', async () => {
  const name = profile(), dir = profilePath(name), held = Promise.withResolvers<string>();
  const owner = await rpc(name, undefined, 'rpc', true, request => request.startsWith('USER:') ? held.promise : undefined);
  const window = await rpc(name);
  try {
    await window.ask('Fix the login redirect');
    const first = window.role(); assert.ok(first?.role === 'window');
    const title = generateWindowTitle(dir, first.id, { mode: 'initial' });
    await until(() => owner.sent.some(s => s.last === 'USER:\nFix the login redirect'));
    await assert.rejects(generateWindowTitle(dir, first.id, { mode: 'regenerate' }), /Already generating/);
    await window.ask('Only on Safari');
    await window.ask('/complete');
    held.resolve('“[Safari login redirect.]”');
    assert.equal(await title, 'Safari login redirect');
    const saved = readRun(dir, first.id);
    assert.equal(saved.title, 'Safari login redirect');
    assert.equal(saved.state, 'completed');
    assert.ok(saved.handoff?.delivered);
    assert.ok(readUsage(dir).entries.some(entry => entry.role === 'compactor'));

    await window.ask('Optimize the search index');
    const next = window.role(); assert.ok(next?.role === 'window' && next.id !== first.id);
    await generateWindowTitle(dir, next.id, { mode: 'regenerate', previousTitle: 'My manual name' });
    const requests = () => owner.sent.filter(s => s.last.startsWith('USER:'));
    assert.match(requests()[1].system, /My manual name/);
    assert.equal(requests()[1].last, 'USER:\nOptimize the search index\n\nASSISTANT:\nReply: Optimize the search index');
    await generateWindowTitle(dir, first.id, { mode: 'regenerate' });
    assert.match(requests()[2].system, /Safari login redirect/);
    assert.match(requests()[2].last, /Only on Safari/);
    assert.doesNotMatch(requests()[2].last, /search index/);
  } finally { held.resolve(''); await window.close(); await owner.close(); }
});

test('a terminal window\'s first message, like an RPC window\'s, reaches the main agent on its next turn without one of its own', async () => {
  const name = profile(), owner = await rpc(name), events: WindowEvent[][] = [[], []];
  const clients = await Promise.all(events.map(list => connectWindow(profilePath(name), event => list.push(event), () => {})));
  try {
    for (const [i, task] of ['Count the files.', 'List the tests.'].entries()) {
      await clients[i].request('start', task, root);
      await until(() => events[i].some(e => e.name === 'message' && e.from === 'agent'));
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(!owner.sent.some(s => s.messages.some(m => m.includes('User started'))), 'no main agent turn');
    await owner.ask('Anything new?');
    const main = owner.sent.find(s => s.messages.at(-1)?.includes('[OptChat status]'))!;
    assert.match(main.messages.join('\n'), /User started a connected conversation in/);
    assert.match(main.messages.at(-1)!, /Open connected windows: .*Count the files.*List the tests/);
    const starts = logged(name).filter(text => /^\[\w+\] User started/.test(text)).map(text => text.match(/Initial message: (.*)/)?.[1]);
    assert.deepEqual(starts, ['Count the files.', 'List the tests.'], 'after the user\'s message, in the order the windows started');
  } finally { for (const client of clients) client.close(); await owner.close(); }
});

test('a window that starts and ends while the main agent works: its start still comes before its handoff', async () => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const name = profile(), owner = await rpc(name, undefined, 'rpc', true, request => request === 'Work on.' ? held : undefined), window = await rpc(name);
  try {
    const working = owner.ask('Work on.');
    await until(() => owner.sent.some(s => s.last === 'Work on.'));
    await window.ask('Quick question?');
    const role = window.role(), id = role?.role === 'window' ? role.id : undefined;
    await window.ask('/complete');
    await until(() => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8').includes('Connected conversation completed.'));
    release(); await working;
    await owner.ask('Anything new?');
    assert.deepEqual(logged(name).filter(text => text.startsWith(`[${id}]`)).map(text => text.split(' ')[1]), ['User', 'Connected'], 'the start, then the handoff');
  } finally { release(); await window.close(); await owner.close(); }
});

test('a window that completes and then closes is handed off once', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  try {
    await window.ask('Ship it.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    await window.ask('/complete');
    await window.close();
    // The owner's fixture model echoes what it gets, so its reply quotes the report too.
    const reports = () => logged(name).filter(text => text.includes(`[${id}] Connected conversation`) && !text.startsWith('Reply:')).length;
    await until(() => reports() > 0 && !owner.session.isStreaming);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(reports(), 1, 'its socket dropping after the handoff ends nothing more');
  } finally { await owner.close(); }
});

test('a completed window\'s session resumed in a new process starts a new conversation without the completed one', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  try {
    // Later, as a host resumes a thread: once the owner has the closed conversation's handoff and is done with it. Before that its
    // lock may answer the resumed window too late on a slow machine (they share this process), which then refuses to open.
    const handedOff = () => { const role = window.role(), id = role?.role === 'window' ? role.id : '';
      return until(() => logged(name).some(text => text.includes(`[${id}] Connected conversation`) && !text.startsWith('Reply:')) && !owner.session.isStreaming); };
    await window.ask('First topic.');
    await window.ask('/complete');
    // The host released the process and resumes the thread later: Pi closes the session, then starts it again from its file.
    await window.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    await handedOff();
    await window.session.extensionRunner.emit({ type: 'session_start', reason: 'resume' });
    const role = window.role();
    assert.ok(role?.role === 'window' && !role.completed);
    assert.equal(await window.ask('Second topic.'), 'Reply: Second topic.');
    assert.equal(window.sent.at(-1)!.messages.length, 1, 'the completed conversation stays out of its context');
    assert.match(window.sent.at(-1)!.system, /You are a connected window of OptChat/, 'with its system prompt still in front');
    assert.deepEqual(window.errors, []);
    assertBoundary(window);
    // Back on a branch from before /complete (Pi's tree navigation), that conversation is this window's again.
    const first = window.session.sessionManager.getEntries().find(e => e.type === 'message' && e.message.role === 'assistant');
    window.session.sessionManager.branch(first!.id);
    await window.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    await handedOff();
    await window.session.extensionRunner.emit({ type: 'session_start', reason: 'resume' });
    assert.deepEqual(window.errors, []);
    await window.ask('Back again.');
    assert.equal(window.sent.at(-1)!.messages.length, 3, 'its request, the reply, then the new one');
  } finally { await window.close(); await owner.close(); }
});

test('Pi\'s own compaction in a window keeps its conversation going with the view on the newest request', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  try {
    await owner.ask('The colour is teal.');
    await window.ask('One.'); await window.ask('Two.'); await window.ask('Three.');
    await window.session.compact();
    assert.equal(await window.ask('Four?'), 'Reply: Four?');
    const request = window.sent.at(-1)!.messages, at = request.findIndex(m => m.includes('<chat>'));
    assert.ok(request.length < 7, 'compacted');
    assert.ok(at >= 0 && request[at].includes('Four?') && request[at].includes('The colour is teal.'), 'the view, on the newest request');
  } finally { await window.close(); await owner.close(); }
});

test('a window keeps its conversation when Pi binds the same session again, and its record survives an owner restart', async () => {
  const name = profile();
  let owner = await rpc(name);
  const window = await rpc(name);
  try {
    await window.ask('Keep going.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    // RPC binds extensions twice after new_session (#258).
    await window.session.extensionRunner.emit({ type: 'session_start', reason: 'new' });
    const again = window.role();
    assert.equal(again?.role === 'window' && again.id, id, 'the same window');
    await owner.close();
    owner = await rpc(name);
    await new Promise(resolve => setTimeout(resolve, 300));
    const saved = JSON.parse(readFileSync(join(profilePath(name), 'runs', `${id}.optchat.json`), 'utf8')) as { state: string; handoff?: unknown };
    assert.equal(saved.state, 'running', 'its process is alive, so a restart does not end it');
    assert.equal(saved.handoff, undefined);
    assert.ok(!owner.sent.some(s => s.last.includes(`[${id}] Connected conversation`)), 'nor hands it off');
  } finally { await window.close(); await owner.close(); }
});

test('with no owner to reach, a window still answers from memory on disk and its handoff waits for the next owner', async () => {
  const name = profile(), seed = await rpc(name);
  await seed.ask('The password hint is lighthouse.'); await seed.close();
  // A headless run holding the profile serves no windows.
  const unlock = await lockProfile(profilePath(name), `${name} · PID 1 · elsewhere`);
  const window = await rpc(name);
  try {
    assert.deepEqual({ ...window.role(), id: undefined }, { role: 'window', profile: name, id: undefined, connected: false, completed: false });
    assert.equal(await window.ask('What is the hint?'), 'Reply: What is the hint?');
    assert.match(window.sent[0].messages.join('\n'), /lighthouse/);
    await window.ask('/complete');
    assert.match(window.notes.at(-1) ?? '', /waits in the profile/);
    await window.ask('Later request in the same session');
    await window.ask('/complete');
  } finally { await window.close(); await unlock(); }
  const owner = await rpc(name);
  try {
    await until(() => owner.sent.some(s => s.last.includes('Connected conversation completed.')));
    assert.match(owner.sent.find(s => s.last.includes('Connected conversation completed.'))!.last, /Handoff: the user asked about the colour/);
    await until(() => readdirSync(join(profilePath(name), 'remote-windows')).length === 0);
    const first = readRuns(profilePath(name)).find(run => run.task === 'What is the hint?')!;
    assert.doesNotMatch(readFileSync(first.sessionFile!, 'utf8'), /Later request/);
  } finally { await owner.close(); }
});

test('--optchat-connect join needs a running owner, and off refuses a busy profile as before', async () => {
  const name = profile();
  const alone = await rpc(name, 'join');
  try { assert.match(alone.errors[0] ?? '', /No running OptChat session/); } finally { await alone.close(); }
  const owner = await rpc(name), refused = await rpc(name, 'off');
  try {
    assert.match(refused.errors[0] ?? '', /Profile already running/);
    assert.equal(await refused.ask('Hello'), undefined);
  } finally { await refused.close(); await owner.close(); }
});

test('JSON mode never joins a busy profile, by flag or by /optchat profile: its output is Pi\'s own events', async () => {
  const name = profile(), owner = await rpc(name), json = await rpc(name, undefined, 'json');
  try {
    await json.ask(`/optchat profile ${name}`);
    assert.match(json.notes.join('\n'), /already running/);
    assert.equal(await json.ask('Hello'), undefined, 'a profile that failed to open blocks prompts');
    assert.equal(owner.sent.length, 0);
  } finally { await json.close(); await owner.close(); }
});

test('/optchat profile in a new RPC session follows --optchat-connect as the flag does: join never opens an idle profile', async () => {
  const name = profile(), joining = await rpc(name, 'join', 'rpc', false);
  try {
    assert.match(joining.errors[0] ?? '', /join needs a profile/);
    process.exitCode = undefined; // As Pi would exit with that error; this test goes on.
    await joining.ask(`/optchat profile ${name}`);
    assert.match(joining.notes.join('\n'), /No running OptChat session/);
    assert.equal(joining.role()?.role, undefined, 'neither owner nor window');
  } finally { await joining.close(); }
});

test('a window registered with an owner that closed queues its /complete, and the next owner delivers that, even after its process is gone', async () => {
  const name = profile();
  let owner = await rpc(name);
  const window = await rpc(name);
  await window.ask('Track the release.');
  await owner.close();
  await window.ask('/complete');
  await window.close();
  // As if the window's process had exited before the next owner opened: its record and its queue entry name a dead process.
  const dead = 2 ** 22 + 12345, dir = profilePath(name), id = readdirSync(join(dir, 'remote-windows'))[0].replace(/\.json$/, '');
  for (const file of [join(dir, 'remote-windows', `${id}.json`), join(dir, 'runs', `${id}.optchat.json`)]) {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number; window?: { pid: number } };
    if (saved.window) saved.window.pid = dead; else saved.pid = dead;
    writeFileSync(file, JSON.stringify(saved));
  }
  owner = await rpc(name);
  try {
    await until(() => owner.sent.some(s => s.last.includes(`[${id}] Connected conversation`)));
    const report = owner.sent.find(s => s.last.includes(`[${id}] Connected conversation`))!.last;
    assert.match(report, /Connected conversation completed\./, 'the window\'s own ending, not the restart\'s');
    assert.match(report, /Handoff: the user asked about the colour/);
    await until(() => !owner.session.isStreaming && logged(name).some(text => text.startsWith(`[${id}] Connected`)));
    assert.deepEqual(logged(name).filter(text => text.startsWith(`[${id}]`)).map(text => text.split(' ')[1]), ['User', 'Connected'], 'the start the last owner saved, then the handoff');
  } finally { await owner.close(); }
});

test('an idle window registers with an owner that opens later, which then hands it off when it closes', async () => {
  const name = profile(), unlock = await lockProfile(profilePath(name), `${name} · PID 1 · elsewhere`);
  const window = await rpc(name);
  await window.ask('Watch the queue.');
  await unlock();
  const owner = await rpc(name);
  try {
    await until(() => { const role = window.role(); return role?.role === 'window' && role.connected; });
    await until(() => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8').includes('User started a connected conversation'));
    // Registered, it leaves the queue.
    await until(() => readdirSync(join(profilePath(name), 'remote-windows')).length === 0);
    await window.close();
    await until(() => owner.sent.some(s => s.last.includes('interrupted (disconnected)')));
  } finally { await owner.close(); }
});

test('a window on a missing profile is refused, and nothing is created', async () => {
  const missing = await rpc('nope', 'join');
  try {
    assert.match(missing.errors[0] ?? '', /does not exist/);
    assert.equal(existsSync(profilePath('nope')), false);
  } finally { await missing.close(); }
});

test('a window can give its worker to a coordinator that starts a follow-up only after the worker reports', async () => {
  const name = profile(), dir = profilePath(name);
  saveConfig(dir, { ...loadConfig(dir), subagentLevels: 2 });
  const held = Promise.withResolvers<string>();
  const spawn = (task: string, adopt?: string[]) => `CALL spawn ${JSON.stringify({ tasks: [{ task }], adopt })}`;
  const owner = await rpc(name, undefined, 'rpc', true, request => {
    if (request.endsWith('Your task:\nworker')) return held.promise;
    if (/^\[\w+\] work done/.test(request)) return spawn('review');
    if (/^\[\w+\] reviewed/.test(request)) return 'final verdict';
    if (request.endsWith('Your task:\nreview')) return 'reviewed';
  });
  const window = await rpc(name);
  const find = (task: string) => readRuns(dir).find(run => run.task === task);
  try {
    await window.ask(spawn('worker'));
    const id = find('worker')!.id;
    assert.match(await window.ask(spawn('coordinate', [id])) ?? '', /Started:/);
    const boss = find('coordinate')!.id;
    await until(() => find('coordinate')?.state === 'waiting');
    assert.equal(find('worker')!.parentId, boss);
    assert.equal(find('review'), undefined);
    held.resolve('work done');
    await until(() => window.sent.some(s => s.last.startsWith(`[${boss}] final verdict`)));
    assert.equal(find('review')?.parentId, boss);
    assert.ok(!window.sent.some(s => s.last.startsWith(`[${id}] work done`)));
  } finally { held.resolve('work done'); await window.close(); await owner.close(); }
});

test('a window\'s spawn starts its subagents on the owner, as their parent: their reports reach the window, and once it has ended the main chat', async () => {
  const name = profile();
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const owner = await rpc(name, undefined, 'rpc', true, request => request.endsWith('slow work') ? held : undefined);
  const window = await rpc(name);
  const spawn = (task: string) => `CALL spawn ${JSON.stringify({ tasks: [{ task }] })}`;
  try {
    await window.ask(spawn('quick work'));
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    const [quick] = readRuns(profilePath(name)).filter(run => run.task === 'quick work');
    assert.equal(quick?.parentId, id, 'the window is its parent, in the owner\'s records');
    await until(() => window.sent.some(s => s.last.startsWith(`[${quick.id}] Reply:`)));
    assert.ok(!owner.sent.some(s => s.last.includes(`[${quick.id}]`)), 'the report went to the window, not the main chat');

    await window.ask(spawn('slow work'));
    const [slow] = readRuns(profilePath(name)).filter(run => run.task === 'slow work');
    await window.close();
    await until(() => readRuns(profilePath(name)).find(run => run.id === id)?.state === 'interrupted');
    release();
    await until(() => owner.sent.some(s => s.last.includes(`[${slow.id}] Reply:`)));
    const after = readRuns(profilePath(name));
    assert.equal(after.find(run => run.id === slow.id)!.parentId, undefined);
    assert.equal(after.find(run => run.id === quick.id)!.parentId, id, 'finished before disconnect');
    assert.ok(!window.sent.some(s => s.last.includes(`[${slow.id}]`)));
  } finally { release(); await window.close(); await owner.close(); }
});

async function desktopOwner(hold?: Parameters<typeof fixtureProvider>[1], name = profile()) {
  const dir = profilePath(name);
  const config = { ...loadConfig(dir), computerUse: true, subagentLevels: 2 };
  saveConfig(dir, config);
  fakeDriver(dir);
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  const sent: Sent[] = [], reports: string[] = [];
  runtime.registerProvider('fixture', fixtureProvider(sent, hold));
  const memory = new Memory(dir, async input => input.source.slice(0, 100));
  const children = new Children(memory, new ModelRegistry(runtime), () => config.subagent, () => '', async text => { reports.push(text); }, assert.fail, dir, {
    allowComputer: true, settings: () => config, builtins: () => ['mcp'], probeComputer: probeDriver,
    createSession: options => createAgentSession({ ...options, modelRuntime: runtime }),
  });
  return { name, dir, children, reports, sent, config, close: async () => { await children.close(); await memory.close(); } };
}

test('a delegating agent can launch, zoom and guide a desktop child within its depth limit', async () => {
  const held = Promise.withResolvers<string>();
  const f = await desktopOwner(request => request.endsWith('coordinate') ? 'CALL computer {"task":"desktop work"}'
    : request.endsWith('desktop work') ? held.promise : undefined);
  try {
    const [parent] = await f.children.spawn([{ task: 'coordinate' }], f.dir);
    await until(() => f.sent.some(s => s.last.endsWith('desktop work')));
    const [child] = f.children.history.descendants(parent);
    assert.equal(child.depth, 2);
    assert.equal(child.computer, true);
    const tools = f.children.live(child.id)!.session.getActiveToolNames();
    assert.ok(!tools.includes('computer') && !tools.includes('spawn'));
    assert.match((await f.children.page(child.id, {}, undefined, parent))!.page, /desktop work/);
    await f.children.guide(parent, child.id, 'check again');
    held.resolve('verified');
    await until(() => !f.children.active);
    assert.ok(f.sent.some(s => s.last.includes('check again')));
    f.config.subagentLevels = 1;
    const [leaf] = await f.children.spawn([{ task: 'leaf' }], f.dir);
    await until(() => !f.children.active);
    assert.ok(!getCurrentTools(JSON.parse(f.sent.at(-1)!.system)).some(t => t.name === 'computer'), leaf);
  } finally { held.resolve('done'); await f.close(); }
});

test('an in-process window delegates desktop work at depth one and transfers it to Main on completion', async () => {
  const held = Promise.withResolvers<string>();
  const f = await desktopOwner(request => request.endsWith('coordinate') ? 'CALL computer {"task":"desktop work"}'
    : request.endsWith('desktop work') ? held.promise : undefined);
  try {
    f.config.subagentLevels = 1;
    const [window] = await f.children.spawn([{ task: 'coordinate' }], f.dir, undefined, undefined, true);
    await until(() => f.sent.some(s => s.last.endsWith('desktop work')));
    const [child] = f.children.history.descendants(window);
    assert.equal(child.depth, 1);
    await f.children.finish(window, 'complete');
    assert.equal(child.parentId, undefined);
    assert.equal(child.inheritedFrom, window);
    await f.children.tell(child.id, 'continue for Main');
    held.resolve('done');
    await until(() => f.reports.some(text => text.includes(child.id) && text.includes('now reports to you')));
  } finally { held.resolve('done'); await f.close(); }
});

test('an RPC window delegates computer through its owner, then hands the live task back to Main', async () => {
  const held = Promise.withResolvers<string>();
  const f = await desktopOwner(request => request.endsWith('desktop work') ? held.promise : undefined);
  const close = await serveWindows(f.dir, f.children, () => true, async () => {});
  const window = await rpc(f.name, 'join');
  try {
    const task = { task: 'desktop work', cwd: f.dir };
    const result = await window.ask(`CALL computer ${JSON.stringify(task)}`);
    assert.match(result ?? '', /Started:/);
    const [child] = f.children.history.list().filter(run => run.computer);
    const role = window.role();
    assert.ok(role?.role === 'window');
    assert.equal(child.parentId, role.id);
    assert.equal(child.cwd, f.dir);
    await until(() => f.sent.some(s => s.last.endsWith('desktop work')));
    assert.match(await window.ask(`CALL zoom ${JSON.stringify({ id: child.id })}`) ?? '', /desktop work/);
    assert.match(await window.ask(`CALL tell ${JSON.stringify({ id: child.id, message: 'verify' })}`) ?? '', /sent|queued/i);
    await window.ask('/complete');
    await until(() => !child.parentId);
    assert.equal(child.inheritedFrom, role.id);
    held.resolve('done');
    await until(() => f.reports.some(text => text.includes(child.id) && text.includes('now reports to you')));
  } finally { held.resolve('done'); await window.close(); await close(); await f.close(); }
});

test('an RPC window targets a remote computer through Home; the worker window can use that same desktop', async () => {
  const held = Promise.withResolvers<string>();
  const f = await desktopOwner();
  f.config.computerLocal = false;
  // A standalone Pi joining an app-owned profile may read a different host default.
  saveConfig(f.dir, { ...f.config, computerUse: undefined });
  const closeWindows = await serveWindows(f.dir, f.children, () => true, async () => {});
  const closeHome = await serveHome(f.dir, f.children, () => true, assert.fail);
  const workspace = mkdtempSync(join(root, 'desktop-'));
  fakeDriver(workspace);
  const runtime = await ModelRuntime.create({ authPath: join(workspace, 'auth.json'), modelsPath: null, modelsStorePath: join(workspace, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', fixtureProvider([], request => request.endsWith('desktop work') ? held.promise : undefined));
  const worker = await serveWorker(workspace, workspace, new ModelRegistry(runtime), assert.fail, { builtins: () => ['mcp'], probeComputer: probeDriver });
  const catalog = createConnection(profileSocket(f.dir, 'remote'));
  const home = createConnection(profileSocket(f.dir, 'remote')), satellite = createConnection(profileSocket(workspace, 'remote'));
  const window = await rpc(f.name, 'join');
  try {
    catalog.write('{"kind":"machines","machines":["lab"],"computers":["lab"]}\n');
    home.write('{"kind":"link","machine":"lab"}\n');
    home.pipe(satellite).pipe(home);
    await until(() => worker.children.computerReady);
    assert.match(await window.ask('CALL computer {"task":"desktop work","machine":"lab"}') ?? '', /Started:/);
    assert.match(window.sent[0].system, /Remote desktops.*lab/);
    const [child] = f.children.history.list().filter(run => run.computer);
    const role = window.role(); assert.ok(role?.role === 'window');
    assert.equal(child.parentId, role.id);
    assert.equal(child.cwd, workspace);
    held.resolve('verified remote');
    await until(() => window.sent.some(s => s.last.startsWith(`[${child.id}] verified remote`)));
    const remote = await rpc('display', undefined, 'rpc', true, undefined, { workerWindow: workspace });
    try {
      assert.match(await remote.ask('CALL computer {"task":"wrong desktop","machine":"other"}') ?? '', /only use their own desktop/);
      const task = { task: 'worker window desktop', cwd: workspace };
      assert.match(await remote.ask(`CALL computer ${JSON.stringify(task)}`) ?? '', /Started:/);
      await until(() => remote.sent.some(s => s.last.includes('] Reply:') && s.last.includes(task.task)));
    } finally { await remote.close(); }
  } finally {
    held.resolve('done'); await window.close(); catalog.destroy(); home.destroy(); satellite.destroy();
    await worker.close(); await closeHome(); await closeWindows(); await f.close();
  }
});

test('a restarted parent gets a desktop interruption notice, never an automatic desktop resume', async () => {
  const held = Promise.withResolvers<string>();
  const f = await desktopOwner(request => request.endsWith('coordinate') ? 'CALL computer {"task":"desktop work"}'
    : request.endsWith('desktop work') ? held.promise : undefined);
  let parent: string, child: string;
  try {
    [parent] = await f.children.spawn([{ task: 'coordinate' }], f.dir);
    await until(() => f.sent.some(s => s.last.endsWith('desktop work')));
    child = f.children.history.descendants(parent)[0].id;
    await until(() => f.children.live(parent)?.info.state === 'waiting');
  } finally { await f.close(); held.resolve('done'); }
  const next = await desktopOwner(undefined, f.name);
  try {
    await next.children.resumeCutOff();
    await until(() => !next.children.active);
    assert.ok(next.sent.some(s => s.last.includes(`Desktop task ${child} was cut off. Use tell to resume it explicitly.`)));
    assert.equal(next.children.history.records.get(child)?.state, 'interrupted');
    assert.ok(!next.reports.some(text => text.startsWith('Pi restarted') && text.includes(`Desktop task ${child}`)));
  } finally { await next.close(); }
});

test('a reconnected RPC window hands an interrupted desktop task to Main for explicit resume', async () => {
  const held = Promise.withResolvers<string>();
  let owner = await desktopOwner(request => request.endsWith('desktop work') ? held.promise : undefined);
  const serve = () => serveWindows(owner.dir, owner.children, () => true, async () => {});
  let close = await serve();
  const window = await rpc(owner.name, 'join');
  try {
    await window.ask(`CALL computer ${JSON.stringify({ task: 'desktop work', cwd: owner.dir })}`);
    await until(() => owner.sent.some(s => s.last.endsWith('desktop work')));
    const [task] = owner.children.history.list().filter(run => run.computer);
    await close(); await owner.close(); held.resolve('done');
    owner = await desktopOwner(undefined, owner.name);
    close = await serve();
    await owner.children.resumeCutOff();
    assert.equal(owner.children.history.records.get(task.id)?.state, 'interrupted');
    await window.ask('Back online');
    await until(() => window.sent.some(s => s.messages.some(m => m.includes(`Desktop task ${task.id} was cut off`))));
    await window.ask('/complete');
    await until(() => !owner.children.history.records.get(task.id)?.parentId);
    assert.match(await owner.children.tell(task.id, 'continue for Main'), /resumed/);
    await until(() => owner.sent.some(s => s.last.includes('continue for Main')));
  } finally { held.resolve('done'); await window.close(); await close(); await owner.close(); }
});

test('aborting an RPC computer launch cancels MCP startup without dropping the window', async () => {
  const f = await desktopOwner();
  fakeDriver(f.dir, { stall: true });
  const close = await serveWindows(f.dir, f.children, () => true, async () => {});
  const window = await rpc(f.name, 'join');
  try {
    const launch = window.ask(`CALL computer ${JSON.stringify({ task: 'never run', cwd: f.dir })}`);
    await until(() => existsSync(join(f.dir, 'pid')));
    await window.session.abort(); await launch;
    await until(() => !f.children.active);
    assert.deepEqual(f.sent, []);
    assert.ok(!f.children.history.list().some(run => run.computer));
    assert.match(await window.ask('CALL models {}') ?? '', /fixture\/fixture/);
    assert.ok(window.roles.every(role => role.role === 'window' && role.connected));
  } finally { await window.close(); await close(); await f.close(); }
});

test('a normal cua server is independent; a reserved namespace blocks startup even under a normalized name', async () => {
  const f = await desktopOwner();
  const mcp = join(f.dir, '.pi', 'mcp.json');
  mkdirSync(join(f.dir, '.pi'), { recursive: true });
  const configure = (name: string) => writeFileSync(mcp, JSON.stringify({ mcpServers: { [name]: { command: process.execPath, args: ['mcp'], enabled: false } } }));
  try {
    configure('optchat-cua');
    await assert.rejects(f.children.computer({ task: 'reserved' }, f.dir), /optchat-cua.*mcp.json.*overrides/);
    assert.equal(existsSync(join(f.dir, 'pid')), false);
    configure('cua');
    fakeDriver(f.dir, { browser: false });
    const id = await f.children.computer({ task: 'bounded desktop' }, f.dir);
    assert.equal(readFileSync(join(f.dir, 'telemetry'), 'utf8'), 'false');
    await until(() => !f.children.active);
    assert.equal(f.children.history.records.get(id)?.state, 'completed');
    const tools = getCurrentTools(JSON.parse(f.sent[0].system)).map(tool => tool.name);
    assert.ok(tools.includes('mcp__optchat_cua__computer') && !tools.includes('mcp__optchat_cua__browser'));
  } finally { await f.close(); }
});

test('turning computer use off during MCP startup prevents the pending task from running', async () => {
  const f = await desktopOwner();
  try {
    const rejected = assert.rejects(f.children.computer({ task: 'never run' }, f.dir), /disabled/);
    await until(() => existsSync(join(f.dir, 'pid')));
    f.config.computerUse = false;
    await rejected;
    assert.deepEqual(f.sent, []);
  } finally { await f.close(); }
});

test('Main and both kinds of connected windows adapt spawn and computer when machines change', async t => {
  let machines: string[] = [];
  t.mock.getter(RemoteHome.prototype, 'machines', () => machines);
  t.mock.getter(RemoteHome.prototype, 'computers', () => machines);
  t.mock.getter(Children.prototype, 'computerReady', () => false);
  const name = profile();
  await updateConfig(profilePath(name), { computerUse: true });
  const owner = await rpc(name), window = await rpc(name);
  const terminal = await connectWindow(profilePath(name), () => {}, () => {});
  try {
    const turns = [
      { names: [] },
      { names: ['lab'], nested: true },
      { names: ['lab'], patch: { subagentLevels: 1 } },
      { names: ['lab'], patch: { subagentLevels: 2 }, nested: true },
      { names: ['lab'], patch: { maxAgents: 1 } },
      { names: [] },
    ];
    for (const [turn, { names, patch, nested = false }] of turns.entries()) {
      if (patch) await updateConfig(profilePath(name), patch);
      machines = names;
      await owner.ask(`Main ${turn}`);
      await window.ask(`RPC ${turn}`);
      await terminal.request(turn ? 'say' : 'start', `Terminal ${turn}`, root);
      const child = () => owner.sent.find(s => s.last.endsWith(`Terminal ${turn}`));
      await until(() => !!child());
      // Pi sends updates to the previous prompt and tool definitions, not a fresh copy every time.
      const systems: SystemMessage[] = JSON.parse(child()!.system);
      for (const [chat, messages] of Object.entries({ main: owner.session.messages, rpc: window.session.messages, terminal: systems })) {
        const spawn = getCurrentTools(messages).find(tool => tool.name === 'spawn');
        assert.ok(spawn && record(spawn.parameters) && record(spawn.parameters.properties), `no spawn in ${chat} on turn ${turn}`);
        assert.equal(Object.hasOwn(spawn.parameters.properties, 'machine'), !!names.length, `${chat} schema on turn ${turn}`);
        const desktop = getCurrentTools(messages).find(tool => tool.name === 'computer');
        if (names.length) assert.ok(desktop && record(desktop.parameters) && record(desktop.parameters.properties) && desktop.parameters.properties.machine);
        else assert.equal(desktop, undefined);
        const prompt = getCurrentSystemPrompt(messages);
        assert.equal(prompt.includes('Only remote desktops'), !!names.length, `${chat} desktop on turn ${turn}`);
        assert.equal(prompt.includes('Remote machines attached'), !!names.length, `${chat} prompt on turn ${turn}`);
        assert.equal(prompt.includes('orchestrate its own subagents'), nested, `${chat} nesting on turn ${turn}`);
        assert.equal(prompt.includes('report back on reconnect'), !!names.length && !nested, `${chat} single level on turn ${turn}`);
      }
    }
  } finally { terminal.close(); await window.close(); await owner.close(); }
});

test('changing the spawn schema does not reactivate an allowlisted search when memory search is off', async t => {
  let machines: string[] = [];
  t.mock.getter(RemoteHome.prototype, 'machines', () => machines);
  const owner = await rpc(profile(), undefined, 'rpc', true, undefined, { tools: ['read', 'spawn', 'search'] });
  t.after(owner.close);
  for (const names of [[], ['lab'], []]) {
    machines = names;
    await owner.ask('Which tools?');
    assert.deepEqual(getCurrentTools(owner.session.messages).map(tool => tool.name).sort(), ['read', 'spawn']);
  }
});

test('excluding spawn also hides the attached machines from the prompt', async t => {
  t.mock.getter(RemoteHome.prototype, 'machines', () => ['lab']);
  const owner = await rpc(profile(), undefined, 'rpc', true, undefined, { excludeTools: ['spawn'] });
  t.after(owner.close);
  await owner.ask('Which tools?');
  assert.ok(!getCurrentTools(owner.session.messages).some(tool => tool.name === 'spawn'));
  assert.doesNotMatch(getCurrentSystemPrompt(owner.session.messages), /Remote machines attached/);
});

test('an older owner only receives ordinary spawns, still as bare tasks', async () => {
  const name = profile(), spawns: unknown[] = [];
  const legacy = createServer(socket => {
    const send = wire(socket, frame => {
      if (frame.kind !== 'request') return;
      if (frame.action !== 'register') spawns.push([frame.action, frame.text]);
      send({ kind: 'reply', id: frame.id, text: frame.action === 'register' ? 'spawn tell models' : 'Started locally' });
    });
  });
  await new Promise<void>(resolve => legacy.listen(profileSocket(profilePath(name), 'windows'), resolve));
  const window = await rpc(name, 'join');
  try {
    const tasks = [{ task: 'build' }];
    assert.match(await window.ask(`CALL spawn ${JSON.stringify({ tasks, machine: 'lab' })}`) ?? '', /older pi-optchat/);
    assert.match(await window.ask(`CALL spawn ${JSON.stringify({ tasks })}`) ?? '', /Started locally/);
    assert.deepEqual(spawns, [['spawn', JSON.stringify(tasks)]]);
  } finally { await window.close(); legacy.close(); }
});

test('a connected window starts, zooms and receives a report from a dedicated RPC worker', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name), workspace = join(root, 'worker');
  const held = Promise.withResolvers<string>();
  const worker = await rpc('', undefined, 'rpc', false, request => request.endsWith('build') ? held.promise : undefined, { worker: workspace });
  const home = createConnection(profileSocket(profilePath(name), 'remote'));
  const satellite = createConnection(profileSocket(workspace, 'remote'));
  try {
    assert.deepEqual(worker.errors, []);
    await worker.ask('misrouted prompt');
    assert.match(worker.notes.join(' '), /cannot accept direct prompts/);
    assert.equal(worker.sent.length, 0);
    home.write('{"kind":"machines","machines":["zulu","alpha"]}\n');
    home.write('{"kind":"link","machine":"lab"}\n');
    home.pipe(satellite).pipe(home);
    await until(() => existsSync(join(workspace, 'context.json')));
    const args = { tasks: [{ task: 'build' }], machine: 'lab' };
    assert.match(await window.ask(`CALL spawn ${JSON.stringify(args)}`) ?? '', /Started:/);
    assert.match(window.sent[0].system, /Remote machines attached.*alpha.*lab.*zulu/);
    const role = window.role(); assert.ok(role?.role === 'window');
    const run = readRuns(profilePath(name)).find(run => run.machine === 'lab')!;
    assert.equal(run.parentId, role.id); assert.equal(run.sessionFile, undefined);
    assert.equal(readRuns(workspace)[0].id, run.id);
    assert.equal(existsSync(join(workspace, 'main')), false);
    await until(() => worker.sent.some(s => s.last.endsWith('build')));
    assert.match(await window.ask(`CALL zoom ${JSON.stringify({ id: run.id })}`) ?? '', /build/);
    held.resolve('remote result');
    await until(() => window.sent.some(s => s.last.startsWith(`[${run.id}] remote result`)));
    assert.ok(!owner.sent.some(s => s.last.includes(`[${run.id}]`)));
  } finally {
    held.resolve('remote result'); home.destroy(); satellite.destroy();
    await worker.close(); await window.close(); await owner.close();
  }
});

test('a worker window starts on Home’s handshake, uses the replica and queues handoffs through a worker restart', async t => {
  const name = profile(), dir = profilePath(name), workspace = join(root, 'worker-window'), replica = join(workspace, 'replica');
  saveConfig(dir, { ...loadConfig(dir), memorySearch: true });
  writeFileSync(join(dir, 'AGENTS.md'), 'Always check the colour.');
  const owner = await rpc(name);
  t.after(owner.close);
  await owner.ask('The colour is teal.');
  assert.doesNotMatch(owner.sent[0].system, /Remote machines attached/);
  const start = () => rpc('', undefined, 'rpc', false, undefined, { worker: workspace });
  const worker = await start();
  t.after(worker.close);
  const unseeded = await rpc(name, undefined, 'rpc', true, undefined, { workerWindow: workspace });
  t.after(unseeded.close);
  assert.match(unseeded.errors.join(' '), /connect.*Home/i);
  assert.equal(unseeded.role(), undefined);
  const home = createConnection(profileSocket(dir, 'remote')), satellite = createConnection(profileSocket(workspace, 'remote'));
  t.after(() => { home.destroy(); satellite.destroy(); });
  home.write('{"kind":"link","machine":"lab"}\n');
  home.pipe(satellite).pipe(home);
  await until(() => existsSync(join(workspace, 'context.json')));
  await owner.ask('Which machines?');
  assert.match(owner.sent.at(-1)!.system, /Remote machines attached.*lab/);
  const window = await rpc('display-only', undefined, 'rpc', true, undefined, { workerWindow: workspace });
  t.after(window.close);
  const first = window.role();
  assert.ok(first?.role === 'window' && first.connected && first.profile === 'display-only');
  await window.ask('First topic');
  const title = await generateWindowTitle(workspace, first.id, { mode: 'initial' });
  assert.ok(title);
  await until(() => readRuns(dir).some(run => run.id === first.id && run.title === title));
  await assert.rejects(generateWindowTitle(dir, first.id, { mode: 'initial' }), /runs on lab and cannot be managed locally/);
  assert.ok(readUsage(workspace).entries.some(entry => entry.role === 'compactor'));
  assert.match(window.sent[0].system, /Always check the colour/);
  assert.match(window.sent[0].messages.join(''), /The colour is teal/);
  assert.ok(window.session.getActiveToolNames().includes('search'));
  assert.match(await window.ask('CALL spawn {"tasks":[{"task":"wrong"}],"machine":"other"}') ?? '', /own machine/);
  mkdirSync(replica);
  writeFileSync(join(replica, 'sync.json'), '{"state":"offline"}');
  assert.match(await window.ask('CALL zoom {"id":0}') ?? '', /Memory sync is offline/);
  applyMemoryDelta(replica, memoryDelta(dir, memoryManifest(replica)));
  assert.match(await window.ask('CALL zoom {"id":0}') ?? '', /The colour is teal/);
  assert.match(await window.ask('CALL search {"text":"teal"}') ?? '', /The colour is teal/);
  assert.match(await window.ask('CALL date {"id":0}') ?? '', /[0-9]{4}/);
  home.destroy(); satellite.destroy();
  await window.ask('/complete');
  assert.ok(window.notes.some(note => note.includes('saved on this machine')));
  await window.ask('Second topic');
  assertBoundary(window);
  const second = window.role();
  assert.ok(second?.role === 'window' && second.connected);
  assert.match(await window.ask(`CALL zoom {"id":"${first.id}"}`) ?? '', /First topic/);
  await worker.close();
  await until(() => { const role = window.role(); return role?.role === 'window' && !role.connected; });
  await window.ask('/complete');
  assert.ok(existsSync(join(workspace, 'remote-windows', `${second.id}.json`)));
  await window.ask('Third topic');
  await window.close();
  const restarted = await start();
  t.after(restarted.close);
  await until(() => readRuns(workspace).filter(run => run.handoff?.delivered).length === 3);
  const recovered = readRun(workspace, second.id);
  assert.match(recovered.handoff!.text!, /Handoff: the user/);
  assert.doesNotMatch(readFileSync(recovered.sessionFile!, 'utf8'), /Third topic/);
  assert.match(readRuns(workspace).find(run => run.task === 'Third topic')!.handoff!.text!, /Summary:.*Third topic/s);
  assert.deepEqual(readdirSync(join(workspace, 'remote-windows')), []);
  assert.ok(!existsSync(profilePath('display-only')));
  assert.deepEqual(window.errors, []);
});

test('a saved worker window belongs to its workspace, not the display name', async t => {
  const name = profile(), config = loadConfig(profilePath(name));
  const local = await rpc(name);
  await local.ask('Only in my local profile');
  const localFile = local.session.sessionManager.getSessionFile()!;
  await local.close();
  const a = join(root, 'machine-a'), b = join(root, 'machine-b');
  const open = async (workerWindow?: string, sessionFile?: string, label = name) => {
    const window = await rpc(label, undefined, 'rpc', true, undefined, { workerWindow, sessionFile });
    t.after(window.close);
    return window;
  };
  for (const worker of [a, b]) {
    mkdirSync(worker);
    writeFileSync(join(worker, 'context.json'), JSON.stringify({ view: '', instructions: '', settings: config, choice: config.subagent, session: 'main' }));
    const service = await rpc('', undefined, 'rpc', false, undefined, { worker });
    t.after(service.close);
  }
  const foreign = await open(a, localFile, 'another-profile');
  assert.equal(foreign.role(), undefined);
  assert.match(foreign.errors.join(' '), /session.*workspace/i);
  const alias = join(root, 'alias-a');
  symlinkSync(a, alias, 'junction');
  const first = await open(alias);
  await first.ask('Only on machine A');
  const file = first.session.sessionManager.getSessionFile()!;
  await first.ask('/complete'); await first.close();
  for (const target of [b, undefined]) {
    const wrong = await open(target, file);
    assert.match(wrong.errors.join(' '), /session.*workspace/i);
    assert.equal(wrong.role(), undefined);
    await wrong.ask('Must not open elsewhere');
    assert.equal(wrong.sent.length, 0);
  }
  assert.equal(readRuns(b).length, 0);
  assert.equal((await open(a, file, 'renamed')).role()?.role, 'window');
});

test('worker-window mode never falls back to opening a local profile', async t => {
  const name = profile(), dir = profilePath(name);
  for (const [mode, workspace, match] of [['rpc', undefined, /not a profile/], ['json', undefined, /RPC workspace/], ['rpc', dir, /cannot run with/]] as const) {
    const window = await rpc(name, undefined, mode, true, undefined, { worker: workspace, workerWindow: dir });
    t.after(window.close);
    assert.match(window.errors.join(' '), match);
    assert.equal(window.role(), undefined);
    await window.ask('must not run');
    assert.equal(window.sent.length, 0);
  }
});

test('remote zoom forwards a single page; aborting an in-flight read leaves the window connected', async t => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  const dir = join(profilePath(name), 'runs', 'remote'), id = 'ba5eba11';
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.optchat.json`), JSON.stringify({ id, machine: 'lab', state: 'running', task: 'build', cwd: '/',
    parentSession: 'session', model: 'fixture', thinking: 'off', started: 1, depth: 1, guidance: [] }));
  const read = Promise.withResolvers<void>();
  const page = t.mock.method(Children.prototype, 'page', async (_id: string, request: { offset?: number }, signal?: AbortSignal) => {
    if (!request.offset) {
      signal?.addEventListener('abort', () => read.resolve(), { once: true });
      await read.promise;
    }
    return { page: 'abc\n[characters 4-7 of 7]' };
  });
  try {
    const zoom = () => window.ask(`CALL zoom ${JSON.stringify({ id, offset: 4, limit: 3 })}`);
    assert.equal(await zoom(), 'Reply: abc\n[characters 4-7 of 7]');
    assert.deepEqual(page.mock.calls[0].arguments.slice(0, 2), [id, { offset: 4, limit: 3 }]);
    const reading = window.ask(`CALL zoom ${JSON.stringify({ id })}`);
    await until(() => page.mock.callCount() === 2);
    const aborting = window.session.abort();
    await until(() => !!page.mock.calls[1].arguments[2]?.aborted);
    await aborting; await reading;
    assert.equal(await zoom(), 'Reply: abc\n[characters 4-7 of 7]');
    assert.ok(window.roles.every(role => role.role === 'window' && role.connected));
  } finally { read.resolve(); await window.close(); await owner.close(); }
});

test('a window\'s agent messages the main agent with tell_main, which only a window has', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  try {
    assert.equal(await window.ask(`CALL tell_main ${JSON.stringify({ message: 'We are on BACK-1.' })}`), 'Reply: Message sent to the main agent.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    // It wakes the main agent, which reads it as the window agent's, not the user's.
    await until(() => owner.sent.some(s => s.messages.some(m => m.includes(`[${id}] Connected agent message: We are on BACK-1.`))));
    assert.ok(!owner.session.getActiveToolNames().includes('tell_main'), 'the main chat has no main to tell');
  } finally { await window.close(); await owner.close(); }
});

test('main and another window can zoom a live window without reading its previous conversation', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name), peer = await rpc(name);
  try {
    await window.ask('First topic.');
    const first = window.role();
    assert.ok(first?.role === 'window');
    await owner.ask('Drain start notice.');
    const live = await owner.ask(`CALL zoom ${JSON.stringify({ id: first.id })}`);
    assert.match(live ?? '', /user\|First topic\.\ntalk\|Reply: First topic\./);

    await window.ask('/complete');
    await window.ask('Current topic.');
    const next = window.role();
    assert.ok(next?.role === 'window' && next.id !== first.id);
    const zoomed = await peer.ask(`CALL zoom ${JSON.stringify({ id: next.id })}`);
    assert.match(zoomed ?? '', /user\|Current topic\.\ntalk\|Reply: Current topic\./);
    assert.doesNotMatch(zoomed ?? '', /First topic/);
    const saved = await peer.ask(`CALL zoom ${JSON.stringify({ id: first.id })}`);
    assert.match(saved ?? '', /user\|First topic\./);
    assert.doesNotMatch(saved ?? '', /Current topic/);
  } finally { await peer.close(); await window.close(); await owner.close(); }
});

test('the main agent can message a connected remote window with tell, keeps it in handoff and zoom, and gets clear errors when disconnected, completing, or outdated', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  try {
    await window.ask('Investigating the release.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    // The start notice reaches the main agent on its next turn and notes that zoom reads and tell reaches the open window.
    await until(() => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8').includes(`[${id}] User started a connected conversation`));
    await owner.ask('Anything new?');
    assert.match(owner.sent.at(-1)!.messages.join('\n'), new RegExp(`\\[${id}\\] User started a connected conversation[\\s\\S]*zoom\\(\\\\?"${id}\\\\?"\\)[\\s\\S]*tell reaches it`));

    const sent = await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'Skip the staging check.' })}`);
    assert.equal(sent, 'Reply: Message sent to the connected window.');
    await until(() => window.sent.some(s => s.last === '[Main agent guidance]\nSkip the staging check.'));

    // Also spawn a child subagent from the window so its report arrives in the window's session: it must not appear as USER in handoff or zoom.
    await window.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'child work' }] })}`);
    const [child] = readRuns(profilePath(name)).filter(run => run.task === 'child work');
    await until(() => window.sent.some(s => s.last.startsWith(`[${child.id}] Reply:`)));

    // An older window (no `receives: true` in registration) is refused with an update/restart error instead of silently dropping guidance.
    const legacy = await connectWindow(profilePath(name), () => {}, () => {});
    try {
      await legacy.request('register', JSON.stringify({ id: 'legacy01', task: 'Old window', cwd: root, model: 'fixture/fixture', thinking: 'off', pid: process.pid }));
      await until(() => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8').includes('[legacy01] User started'));
      await owner.ask('Drain start notice.');
      const outdated = await owner.ask(`CALL tell ${JSON.stringify({ id: 'legacy01', message: 'Hello?' })}`);
      assert.match(outdated ?? '', /older pi-optchat.*Update and restart/);
    } finally { legacy.close(); }

    // Wait for both interrupted handoff turns (legacy01 and window) to settle before calling zoom(id).
    let settled = false;
    const off = owner.session.subscribe(event => {
      if (event.type === 'agent_settled' && owner.sent.some(s => s.last.includes(`[${id}] Connected conversation interrupted`))
        && owner.sent.some(s => s.last.includes('[legacy01] Connected conversation interrupted'))) settled = true;
    });
    try {
      await window.close();
      await until(() => settled);
    } finally { off(); }
    const handoffInput = owner.sent.find(s => s.system.includes('handoff') && s.last.includes('Investigating the release.'))?.last ?? '';
    assert.match(handoffInput, /MAIN AGENT: \[Main agent guidance\]\nSkip the staging check\./);
    assert.doesNotMatch(handoffInput, new RegExp(`USER: \\[${child.id}\\]`), 'child subagent reports are not attributed as USER');
    const zoomed = await owner.ask(`CALL zoom ${JSON.stringify({ id })}`);
    assert.match(zoomed ?? '', /user\|\[Main agent guidance\]\nSkip the staging check\./);
    assert.doesNotMatch(zoomed ?? '', new RegExp(`user\\|\\[${child.id}\\]`), 'child subagent reports are not shown as user in zoom');
  } finally { await window.close(); await owner.close(); }
});

test('tell refuses a disconnected remote window before reconnect and delivers once after it reconnects', async () => {
  const name = profile();
  // Hold the profile with a non-serving lock while a window starts so it runs disconnected without racing a 5s timer.
  const unlock = await lockProfile(profilePath(name), `${name} · PID 1 · elsewhere`);
  let owner: Awaited<ReturnType<typeof rpc>> | undefined;
  const window = await rpc(name);
  try {
    await window.ask('Working offline.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    assert.equal(role?.role === 'window' && role.connected, false);
    // Write the active run record directly, as an owner restart leaves behind before the window's socket reconnects.
    mkdirSync(join(profilePath(name), 'runs'), { recursive: true });
    writeFileSync(join(profilePath(name), 'runs', `${id}.optchat.json`), JSON.stringify({
      id, task: 'Working offline.', cwd: root, model: 'fixture/fixture', thinking: 'off',
      parentSession: '', depth: 1, started: Date.now(), state: 'running', guidance: [], connected: true,
      window: { pid: process.pid },
    }));
    await unlock();
    owner = await rpc(name);
    // Before the window reconnects, tell refuses cleanly.
    assert.equal(window.role()?.role === 'window' && (window.role() as Extract<Role, { role: 'window' }>).connected, false);
    const disconnected = await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'While away.' })}`);
    assert.match(disconnected ?? '', /not connected right now, so tell can't reach it/);

    // A prompt reconnects and registers immediately; after that, tell delivers once.
    await window.ask('Back online.');
    await until(() => { const r = window.role(); return r?.role === 'window' && r.connected; });
    const delivered = await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'Also check the tag.' })}`);
    assert.equal(delivered, 'Reply: Message sent to the connected window.');
    await until(() => window.sent.some(s => s.last === '[Main agent guidance]\nAlso check the tag.'));
    assert.equal(window.sent.filter(s => s.last === '[Main agent guidance]\nAlso check the tag.').length, 1);
    assert.ok(!window.sent.some(s => s.last.includes('While away.')), 'refused tell was never delivered');
  } finally { await unlock().catch(() => {}); await window.close(); await owner?.close(); }
});

test('a reconnecting window stays offline until the restarted owner accepts registration', async t => {
  const name = profile();
  let owner = await rpc(name);
  const window = await rpc(name);
  try {
    await window.ask('Keep going.');
    await owner.close();
    await until(() => { const r = window.role(); return r?.role === 'window' && !r.connected; });
    const offline = window.roles.length;
    // The socket opens, but the owner isn't ready to take the window back yet.
    const refusal = t.mock.method(Children.prototype, 'adopt', async () => { throw new Error('Not ready'); });
    owner = await rpc(name);
    await window.ask('Try reconnecting.');
    assert.ok(refusal.mock.callCount() > 0);
    assert.ok(!window.roles.slice(offline).some(r => r.role === 'window' && r.connected));

    refusal.mock.restore();
    await window.ask('Try again.');
    const role = window.role();
    assert.ok(role?.role === 'window' && role.connected);
  } finally { await window.close(); await owner.close(); }
});

test('tell refuses a remote window that is completing, even after the real window reconnects to a restarted owner mid-/complete', async () => {
  const name = profile();
  let releaseHandoff = () => {};
  const handoff = new Promise<void>(resolve => { releaseHandoff = resolve; });
  let owner = await rpc(name);
  const window = await rpc(name, undefined, 'rpc', true, request => request.startsWith(HANDOFF_REQUEST) ? handoff : undefined);
  try {
    await window.ask('Wrapping up.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    await until(() => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8').includes(`[${id}] User started`));
    await owner.ask('Drain start notice.');
    const completing = window.ask('/complete');
    await until(() => window.sent.some(s => s.last.startsWith(HANDOFF_REQUEST)));
    assert.match(await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'Too late.' })}`) ?? '', /is finishing/);

    // Owner restarts while the real window is still writing its handoff: wait for the window's own reconnect timer to re-register with `completing`.
    await owner.close();
    await until(() => { const r = window.role(); return r?.role === 'window' && !r.connected; });
    owner = await rpc(name);
    await until(() => { const r = window.role(); return r?.role === 'window' && r.connected; });
    assert.match(await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'Still too late.' })}`) ?? '', /is finishing/);

    releaseHandoff();
    await completing;
    assert.ok(!window.sent.some(s => s.last.includes('Too late.') || s.last.includes('Still too late.')));
    const handoffOf = (s: { last: string }) => new RegExp(`^\\[${id}\\] Connected conversation completed`).test(s.last);
    await until(() => owner.sent.some(handoffOf));
    const delivered = owner.sent.find(handoffOf)!.last;
    assert.match(delivered, /Handoff: the user asked about the colour/);
    assert.doesNotMatch(delivered, /Too late|Subagent reports that arrived/);
  } finally { releaseHandoff(); await window.close(); await owner.close(); }
});

test('tell guidance sent while a busy remote window starts /complete before reading it is kept as undelivered in its handoff', async () => {
  const name = profile();
  let releaseWork = () => {};
  const work = new Promise<void>(resolve => { releaseWork = resolve; });
  const owner = await rpc(name);
  const window = await rpc(name, undefined, 'rpc', true, request => request === 'Slow step.' ? work : undefined);
  try {
    await window.ask('First turn.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    await until(() => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8').includes(`[${id}] User started`));
    await owner.ask('Drain start notice.');

    // Start a busy turn in the window, send tell while it is busy (steered, not yet read), then /complete aborts the turn.
    const busy = window.ask('Slow step.');
    await until(() => window.sent.some(s => s.last === 'Slow step.'));
    assert.equal(await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'Check edge case X.' })}`), 'Reply: Message sent to the connected window.');
    // Let the socket event reach the window and queue the steer, then /complete aborts the held turn.
    await new Promise(resolve => setTimeout(resolve, 50));
    const completing = window.ask('/complete');
    await busy;
    await completing;

    // The handoff request itself names the undelivered guidance, and the window's final handoff includes it explicitly.
    const handoffPrompt = window.sent.find(s => s.last.startsWith(HANDOFF_REQUEST))?.last ?? '';
    assert.match(handoffPrompt, /Messages queued for you that you never got:\n\[Main agent guidance\]\nCheck edge case X\./);
    assert.ok(!window.sent.some(s => s.last === '[Main agent guidance]\nCheck edge case X.'), 'the steered guidance never started a turn');
    const handoffOf = (s: { last: string }) => new RegExp(`^\\[${id}\\] Connected conversation completed`).test(s.last);
    await until(() => owner.sent.some(handoffOf));
    const delivered = owner.sent.find(handoffOf)!.last;
    assert.match(delivered, /Messages queued but NOT delivered to the agent:\n\[Main agent guidance\]\nCheck edge case X\./);
  } finally { releaseWork(); await window.close(); await owner.close(); }
});

test('when a remote window\'s /complete handoff turn fails, unread guidance stays explicitly undelivered in the owner\'s compactor fallback (never ordinary MAIN AGENT input)', async () => {
  const name = profile();
  let releaseWork = () => {};
  const work = new Promise<void>(resolve => { releaseWork = resolve; });
  const owner = await rpc(name);
  const window = await rpc(name, undefined, 'rpc', true, request =>
    request === 'Slow step.' ? work : request.startsWith(HANDOFF_REQUEST) ? Promise.reject(new Error('handoff model down')) : undefined);
  try {
    await window.ask('First turn.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    await until(() => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8').includes(`[${id}] User started`));
    await owner.ask('Drain start notice.');

    // Queue tell while busy, then /complete aborts the turn and the window's own handoff model turn fails.
    const busy = window.ask('Slow step.');
    await until(() => window.sent.some(s => s.last === 'Slow step.'));
    assert.equal(await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'Do not deploy yet.' })}`), 'Reply: Message sent to the connected window.');
    await new Promise(resolve => setTimeout(resolve, 50));
    const completing = window.ask('/complete');
    await busy;
    await completing;

    // The owner falls back to the compactor: the guidance must appear ONLY as undelivered, never as ordinary MAIN AGENT input.
    const handoffOf = (s: { last: string }) => new RegExp(`^\\[${id}\\] Connected conversation completed`).test(s.last);
    await until(() => owner.sent.some(handoffOf));
    const compactorInput = owner.sent.find(s => s.system.includes('handoff') && s.last.includes('First turn.'))?.last ?? '';
    assert.match(compactorInput, /Messages queued but NOT delivered to this agent:\n\[Main agent guidance\]\nDo not deploy yet\./);
    assert.doesNotMatch(compactorInput, /MAIN AGENT: \[Main agent guidance\]\nDo not deploy yet\./);
    const delivered = owner.sent.find(handoffOf)!.last;
    assert.match(delivered, /Summary:/, 'the owner compactor wrote the fallback summary');
    assert.match(delivered, /Messages queued but NOT delivered to the agent:\n\[Main agent guidance\]\nDo not deploy yet\./);
  } finally { releaseWork(); await window.close(); await owner.close(); }
});

test('delivered guidance stays in zoom and compactor fallback when an identical undelivered guidance is recorded without entering the session (#349)', async () => {
  const name = profile(), owner = await rpc(name);
  try {
    // Build a saved remote-window session that has one delivered guidance X (before /complete) and no drained copy.
    const dir = mkdtempSync(join(root, 'late-'));
    const manager = SessionManager.create(dir, dir);
    const guidance = '[Main agent guidance]\nDo not deploy yet.';
    manager.appendMessage({ role: 'user', content: 'First turn.', timestamp: 1 });
    manager.appendCustomMessageEntry('optchat-report', guidance, true);
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Understood.' }], api: 'openai-completions', provider: 'fixture', model: 'fixture',
      stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 2 });

    // Hand it off over the window socket with `undelivered: [guidance]` (as when identical X arrived in `late` after `/complete` started) and no handoff text so the owner compactor runs.
    const id = 'late0001';
    const client = await connectWindow(profilePath(name), () => {}, () => {});
    let settled = false;
    const off = owner.session.subscribe(event => {
      if (event.type === 'agent_settled' && owner.sent.some(s => s.last.includes(`[${id}] Connected conversation completed`))) settled = true;
    });
    try {
      await client.request('register', JSON.stringify({ id, task: 'First turn.', cwd: dir, model: 'fixture/fixture', thinking: 'off', pid: process.pid, session: manager.getSessionFile(), receives: true }));
      await client.request('handoff', undefined, undefined, { undelivered: [guidance] });
      await until(() => settled);
    } finally { off(); client.close(); }

    const compactorInput = owner.sent.find(s => s.system.includes('handoff') && s.last.includes(`AGENT ${id}`))?.last ?? '';
    assert.equal(compactorInput.match(/MAIN AGENT: \[Main agent guidance\]\nDo not deploy yet\./g)?.length, 1, 'earlier delivered guidance stays in compactor evidence');
    assert.match(compactorInput, /Messages queued but NOT delivered to this agent:\n\[Main agent guidance\]\nDo not deploy yet\./, 'late undelivered copy is still reported as undelivered');
    const zoomed = await owner.ask(`CALL zoom ${JSON.stringify({ id })}`);
    assert.equal(zoomed?.match(/user\|\[Main agent guidance\]\nDo not deploy yet\./g)?.length, 1, 'earlier delivered guidance stays in zoom');
  } finally { await owner.close(); }
});

test('when two steered tells drain across an intermediate stop reply during a failing /complete, both stay undelivered only (#349)', async () => {
  const name = profile();
  let releaseWork = () => {}, handoffCalls = 0;
  const work = new Promise<void>(resolve => { releaseWork = resolve; });
  const owner = await rpc(name);
  const window = await rpc(name, undefined, 'rpc', true, (request, lastRole) => {
    if (request === 'Slow step.') return work;
    // First handoff call succeeds (stop reply), then Pi drains the second steer (which context() hides, leaving the prior
    // assistant reply at the tail); fail that second call so the owner's compactor fallback runs.
    if (lastRole === 'assistant' && request.startsWith('Handoff:')) { handoffCalls++; return Promise.reject(new Error('handoff model down')); }
    if (request.startsWith(HANDOFF_REQUEST)) { handoffCalls++; return undefined; }
    return undefined;
  });
  try {
    await window.ask('First turn.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    await until(() => readFileSync(join(profilePath(name), 'pending-reports.json'), 'utf8').includes(`[${id}] User started`));
    await owner.ask('Drain start notice.');

    const busy = window.ask('Slow step.');
    await until(() => window.sent.some(s => s.last === 'Slow step.'));
    assert.equal(await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'First queued note.' })}`), 'Reply: Message sent to the connected window.');
    assert.equal(await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'Second queued note.' })}`), 'Reply: Message sent to the connected window.');
    await new Promise(resolve => setTimeout(resolve, 50));
    const handoffOf = (s: { last: string }) => new RegExp(`^\\[${id}\\] Connected conversation completed`).test(s.last);
    let settled = false;
    const off = owner.session.subscribe(event => {
      if (event.type === 'agent_settled' && owner.sent.some(handoffOf)) settled = true;
    });
    try {
      const completing = window.ask('/complete');
      await busy;
      await completing;
      await until(() => settled);
    } finally { off(); }
    assert.equal(handoffCalls, 2, 'Pi ran a second model call after draining the second steer past the first stop reply');
    const compactorInput = owner.sent.find(s => s.system.includes('handoff') && s.last.includes(`AGENT ${id}`))?.last ?? '';
    assert.match(compactorInput, /Messages queued but NOT delivered to this agent:[\s\S]*First queued note\.[\s\S]*Second queued note\./);
    assert.doesNotMatch(compactorInput, /MAIN AGENT: \[Main agent guidance\]\nFirst queued note\./);
    assert.doesNotMatch(compactorInput, /MAIN AGENT: \[Main agent guidance\]\nSecond queued note\./);
    const zoomed = await owner.ask(`CALL zoom ${JSON.stringify({ id })}`);
    assert.match(zoomed ?? '', /user\|First turn\./);
    assert.doesNotMatch(zoomed ?? '', /First queued note\.|Second queued note\./);
  } finally { releaseWork(); await window.close(); await owner.close(); }
});

test('reopening a session after an interrupted /complete keeps subsequent delivered guidance in zoom and compactor fallback (#349)', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  try {
    // Seed a saved session whose previous /complete wrote HANDOFF_TYPE but never wrote COMPLETED_TYPE.
    window.session.sessionManager.appendMessage({ role: 'user', content: 'Earlier task.', timestamp: 1 });
    window.session.sessionManager.appendCustomMessageEntry('optchat-handoff-request', 'Write the interrupted handoff.', false);
    await window.ask('Continue after restart.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    assert.ok(id);
    await owner.ask('Check in.');

    assert.equal(await owner.ask(`CALL tell ${JSON.stringify({ id, message: 'A real instruction after reopening.' })}`), 'Reply: Message sent to the connected window.');
    await until(() => window.sent.some(s => s.last === '[Main agent guidance]\nA real instruction after reopening.'));
    await window.session.waitForIdle();

    let settled = false;
    const off = owner.session.subscribe(event => {
      if (event.type === 'agent_settled' && owner.sent.some(s => s.last.includes(`[${id}] Connected conversation interrupted`))) settled = true;
    });
    try {
      await window.close();
      await until(() => settled);
    } finally { off(); }

    const compactorInput = owner.sent.find(s => s.system.includes('handoff') && s.last.includes(`AGENT ${id}`))?.last ?? '';
    assert.match(compactorInput, /MAIN AGENT: \[Main agent guidance\]\nA real instruction after reopening\./, 'delivered guidance after reopening stays in compactor evidence');
    const zoomed = await owner.ask(`CALL zoom ${JSON.stringify({ id })}`);
    assert.match(zoomed ?? '', /user\|\[Main agent guidance\]\nA real instruction after reopening\./, 'delivered guidance after reopening stays in zoom');
  } finally { await window.close(); await owner.close(); }
});

test('a child subagent report queued while a remote window is busy before /complete stays as an unread report in the handoff without steering it', async () => {
  const name = profile();
  let releaseChild = () => {}, releaseWork = () => {};
  const childWork = new Promise<void>(resolve => { releaseChild = resolve; });
  const slowWork = new Promise<void>(resolve => { releaseWork = resolve; });
  const owner = await rpc(name, undefined, 'rpc', true, request => request.endsWith('bg check') ? childWork : undefined);
  const window = await rpc(name, undefined, 'rpc', true, request => request === 'Slow step.' ? slowWork : undefined);
  try {
    await window.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'bg check' }] })}`);
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    const [child] = readRuns(profilePath(name)).filter(run => run.task === 'bg check');
    assert.ok(child);

    // Window starts a busy turn; while busy, the child finishes and its report reaches the window's steering queue; then /complete runs before the next tool boundary.
    const busy = window.ask('Slow step.');
    await until(() => window.sent.some(s => s.last === 'Slow step.'));
    releaseChild();
    await until(() => readRuns(profilePath(name)).find(run => run.id === child.id)?.state === 'completed');
    await new Promise(resolve => setTimeout(resolve, 100));
    const completing = window.ask('/complete');
    await busy;
    await completing;

    // The child report did not steer the handoff turn, was named as unread in the handoff prompt, and appears in the delivered handoff.
    const handoffPrompt = window.sent.find(s => s.last.startsWith(HANDOFF_REQUEST))?.last ?? '';
    assert.match(handoffPrompt, new RegExp(`Reports from your subagents that you never read:[\\s\\S]*\\[${child.id}\\] Reply:`));
    assert.ok(!window.sent.some(s => s.last.startsWith(`[${child.id}] Reply:`)), 'the queued report did not steer into a turn');
    const handoffOf = (s: { last: string }) => new RegExp(`^\\[${id}\\] Connected conversation completed`).test(s.last);
    await until(() => owner.sent.some(handoffOf));
    const delivered = owner.sent.find(handoffOf)!.last;
    assert.match(delivered, /Handoff: the user asked about the colour/);
    assert.match(delivered, new RegExp(`Subagent reports that arrived while this conversation ended:[\\s\\S]*\\[${child.id}\\] Reply:`));
  } finally { releaseChild(); releaseWork(); await window.close(); await owner.close(); }
});

test('branching back before /complete and adding a new finding keeps it in both the compactor handoff and zoom', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  try {
    await window.ask('Initial question.');
    await window.ask('/complete');
    const firstId = window.role()?.role === 'window' ? (window.role() as Extract<Role, { role: 'window' }>).id : '';
    await until(() => logged(name).some(text => text.includes(`[${firstId}] Connected conversation`)) && !owner.session.isStreaming);

    // Branch back to before `/complete` and resume the session, then add a new finding and close without `/complete`.
    const beforeComplete = window.session.sessionManager.getEntries().find(e => e.type === 'message' && e.message.role === 'assistant');
    window.session.sessionManager.branch(beforeComplete!.id);
    await window.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    await window.session.extensionRunner.emit({ type: 'session_start', reason: 'resume' });
    await window.ask('New branch finding: root cause is missing index.');
    const secondId = window.role()?.role === 'window' ? (window.role() as Extract<Role, { role: 'window' }>).id : '';
    assert.ok(secondId && secondId !== firstId);

    let settled = false;
    const off = owner.session.subscribe(event => {
      if (event.type === 'agent_settled' && owner.sent.some(s => s.last.includes(`[${secondId}] Connected conversation interrupted`))) settled = true;
    });
    try {
      await window.close();
      await until(() => settled);
    } finally { off(); }

    const compactorInput = owner.sent.find(s => s.system.includes('handoff') && s.last.includes(`AGENT ${secondId}`))?.last ?? '';
    assert.match(compactorInput, /New branch finding: root cause is missing index\./, 'branched finding survives in compactor input');
    const zoomed = await owner.ask(`CALL zoom ${JSON.stringify({ id: secondId })}`);
    assert.match(zoomed ?? '', /New branch finding: root cause is missing index\./, 'branched finding survives in zoom');
  } finally { await window.close(); await owner.close(); }
});

test('a verification tool call run during a failing /complete handoff is preserved in the compactor fallback and zoom', async () => {
  const name = profile();
  const owner = await rpc(name);
  let handoffStep = 0;
  const window = await rpc(name, undefined, 'rpc', true, (request, lastRole) => {
    if (request.startsWith(HANDOFF_REQUEST) && handoffStep === 0) {
      handoffStep = 1;
      return `CALL models ${JSON.stringify({})}`;
    }
    if (lastRole === 'toolResult' && handoffStep === 1) {
      handoffStep = 2;
      return Promise.reject(new Error('handoff failed after verification'));
    }
    return undefined;
  });
  try {
    await window.ask('Check the setup.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    let settled = false;
    const off = owner.session.subscribe(event => {
      if (event.type === 'agent_settled' && owner.sent.some(s => s.last.includes(`[${id}] Connected conversation completed`))) settled = true;
    });
    try {
      await window.ask('/complete');
      await until(() => settled);
    } finally { off(); }

    const compactorInput = owner.sent.find(s => s.system.includes('handoff') && s.last.includes(`AGENT ${id}`))?.last ?? '';
    assert.match(compactorInput, /TOOL CALL: models/, 'verification tool call is kept for the compactor');
    assert.match(compactorInput, /TOOL RESULT \(models, error=false\):/, 'verification tool result is kept for the compactor');
    const zoomed = await owner.ask(`CALL zoom ${JSON.stringify({ id })}`);
    assert.match(zoomed ?? '', /tool\|models/, 'verification tool call is kept in zoom');
    assert.match(zoomed ?? '', /echo\|models:/, 'verification tool result is kept in zoom');
  } finally { await window.close(); await owner.close(); }
});

test('a remote window whose written /complete handoff is itself JSON is delivered intact, never mistaken for a protocol envelope', async () => {
  const name = profile(), owner = await rpc(name);
  const jsonSummary = JSON.stringify({ conclusion: 'Ready to ship', checks: ['unit', 'e2e'] });
  const window = await rpc(name, undefined, 'rpc', true, request => request.startsWith(HANDOFF_REQUEST) ? jsonSummary : undefined);
  try {
    await window.ask('Give me a JSON summary.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    await window.ask('/complete');
    const handoffOf = (s: { last: string }) => new RegExp(`^\\[${id}\\] Connected conversation completed`).test(s.last);
    await until(() => owner.sent.some(handoffOf));
    const delivered = owner.sent.find(handoffOf)!.last;
    assert.ok(delivered.includes(jsonSummary), 'the JSON handoff text arrives verbatim');
    assert.ok(!owner.sent.some(s => s.system.includes('handoff') && s.last.includes(`AGENT ${id}`)), 'compactor fallback is not invoked');
  } finally { await window.close(); await owner.close(); }
});

test('a window\'s spawn with no owner to reach fails and says so', async () => {
  const name = profile(), owner = await rpc(name), window = await rpc(name);
  try {
    await window.ask('Hello');
    await owner.close();
    await until(() => { const role = window.role(); return role?.role === "window" && !role.connected; });
    assert.match(await window.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'work' }] })}`) ?? '', /^Reply: No main window is reachable/);
  } finally { await window.close(); await owner.close(); }
});

test('a report for a window that is writing its handoff goes to the main chat, not into the handoff turn', async () => {
  const name = profile();
  let releaseChild = () => {}, releaseHandoff = () => {};
  const child = new Promise<void>(resolve => { releaseChild = resolve; }), handoff = new Promise<void>(resolve => { releaseHandoff = resolve; });
  const owner = await rpc(name, undefined, 'rpc', true, request => request.endsWith('late work') ? child : undefined);
  const window = await rpc(name, undefined, 'rpc', true, request => request.startsWith(HANDOFF_REQUEST) ? handoff : undefined);
  try {
    await window.ask(`CALL spawn ${JSON.stringify({ tasks: [{ task: 'late work' }] })}`);
    const [late] = readRuns(profilePath(name)).filter(run => run.task === 'late work');
    const completing = window.ask('/complete');
    await until(() => window.sent.some(s => s.last.startsWith(HANDOFF_REQUEST)));
    releaseChild();
    await until(() => readRuns(profilePath(name)).find(run => run.id === late.id)?.state === 'completed');
    assert.equal(readRuns(profilePath(name)).find(run => run.id === late.id)!.parentId, undefined, 'Main owns it before the handoff finishes');
    releaseHandoff();
    await completing;
    const handoffOf = (s: { last: string }) => /^\[\w+\] Connected conversation completed/.test(s.last);
    await until(() => owner.sent.some(handoffOf));
    const delivered = owner.sent.find(handoffOf)!.last;
    assert.match(delivered, /Handoff: the user asked about the colour/, 'the handoff is the window\'s answer to the handoff request');
    assert.doesNotMatch(delivered, new RegExp(`\\[${late.id}\\] Reply`));
    await until(() => owner.sent.some(s => s.last.startsWith(`[${late.id}] Reply:`)));
    assert.match(owner.sent.find(s => s.last.startsWith(`[${late.id}] Reply:`))!.last, new RegExp(`connected window ${late.parentId}`));
    assert.match(delivered, new RegExp(`Transferred to Main.*${late.id}`));
  } finally { releaseChild(); releaseHandoff(); await window.close(); await owner.close(); }
});


test('only desktop RPC sessions get window tools and only Main needs a target', async t => {
  const name = profile(), calls: unknown[] = [];
  const host = () => rpc(name, undefined, 'rpc', true, undefined, { windowTools: async (title, request) => {
    assert.equal(title, 'optchat.window');
    calls.push(JSON.parse(request!));
    return 'Accepted';
  } });
  const main = await host(), side = await host(), other = await rpc(name);
  t.after(async () => { await other.close(); await side.close(); await main.close(); });
  assert.match(await main.ask('CALL complete_window {}') ?? '', /Name the connected window/);
  assert.equal(await main.ask('CALL open_window {"title":"Side","prompt":"Start"}'), 'Reply: Accepted');
  assert.equal(await side.ask('CALL complete_window {}'), 'Reply: Accepted');
  await other.ask('Hello');
  assert.ok(!other.session.getActiveToolNames().includes('open_window'));
  assert.deepEqual(calls, [{ action: 'open', title: 'Side', prompt: 'Start' }, { action: 'complete' }]);
});

test('Main can tell an open RPC window to take over its subagent and receive the result', async () => {
  const name = profile(), held = Promise.withResolvers<string>();
  const owner = await rpc(name, undefined, 'rpc', true, request => request.endsWith('Your task:\nworker') ? held.promise : undefined);
  const window = await rpc(name);
  try {
    await owner.ask('Prepare.');
    assert.match(await owner.ask('CALL spawn {"tasks":[{"task":"worker"}]}') ?? '', /Started/);
    await window.ask('Reviewing.');
    const role = window.role(), id = role?.role === 'window' ? role.id : '';
    await owner.ask('Read window notice.');
    const worker = readRuns(profilePath(name)).find(run => run.task === 'worker')!.id;
    const handover = `CALL tell ${JSON.stringify({ id, message: 'Coordinate.', adopt: [worker] })}`;
    assert.match(await window.ask(handover) ?? '', /Only Main/);
    const tell = owner.session.agent.state.tools.find(tool => tool.name === 'tell')!;
    await tell.execute('test', { id, message: 'Coordinate.', adopt: [worker] });
    await until(() => window.sent.some(s => s.last.includes(`Coordinate.\n\nYou now manage ${worker}`)));
    await window.session.waitForIdle();
    assert.match(await window.ask(`CALL tell ${JSON.stringify({ id: worker, message: 'Finish.' })}`) ?? '', /queued/);
    held.resolve('work done');
    await until(() => window.sent.some(s => s.last.startsWith(`[${worker}]`)));
    assert.equal(readRuns(profilePath(name)).find(run => run.id === worker)?.parentId, id);
  } finally { held.resolve('work done'); await window.close(); await owner.close(); }
});
