import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createConnection, Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { random, seed as traceSeed, soak } from './fixtures/reliability.ts';
import { fakeDriver, probeDriver } from './fixtures/cua.ts';
import { fixtureProvider, type Sent } from './fixtures/rpc-provider.ts';
import { AgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { REMOTE_PROTOCOL, applyMemoryDelta, attachAgent, memoryDelta, memoryDirectory, memoryManifest, profileSocket, readRuns } from '../src/files.ts';
import { Memory } from '../src/memory.ts';
import { PendingReports } from '../src/pending-reports.ts';
import { TranscriptPulls } from '../src/remote/transcripts.ts';
import { serveHome } from '../src/remote/home.ts';
import { MAX_FRAME, receive, send, type CatalogEvent, type ToHome, type ToWorker } from '../src/remote/protocol.ts';
import { OFFLINE, serveWorker } from '../src/remote/worker.ts';
import { connectWindow } from '../src/window-client.ts';
import { serveWindows } from '../src/window-bridge.ts';
import { isSibling, queueWindow } from '../src/runs.ts';
import { memoryTools } from '../src/tools.ts';
import { emptyUsage, UsageLedger } from '../src/usage.ts';
import { runTranscript, textContent } from '../src/transcript.ts';

async function until(check: () => unknown) {
  const deadline = Date.now() + 10_000;
  while (!check()) { if (Date.now() > deadline) throw new Error(`Timed out waiting for ${check}`); await delay(10); }
}

async function setup(t: TestContext, maxAgents = 4, groupReports = false, workspace = mkdtempSync(join(tmpdir(), 'worker-'))) {
  const dir = mkdtempSync(join(tmpdir(), 'home-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const calls: Sent[] = [], release = new Map<string, () => void>();
  const provider = fixtureProvider(calls, request => {
    const task = request.startsWith('Ending:') && request.includes('hold summary') ? 'hold summary' : request.split('Your task:\n').at(-1)!;
    if (task === 'drive here') return 'CALL computer {"task":"hold nested"}';
    if (task === 'fail after turn starts') return Promise.reject(new Error('fixture provider failed'));
    if (task.startsWith('hold')) return new Promise<string>(resolve => release.set(task, () => resolve(`finished ${task}`)));
  });
  runtime.registerProvider('fixture', provider);
  runtime.registerProvider('desktop', provider);
  const registry = new ModelRegistry(runtime), warnings: string[] = [], warn = (text: string) => warnings.push(text);
  let memory = new Memory(dir, async () => 'summary');
  const reports = new PendingReports(dir);
  memory.append('user', 'first frozen view');
  const choice = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
  const config = { computerUse: false, computerLocal: true, computer: { ...choice, provider: 'desktop' }, computerPermissionMode: 'bounded' as const };
  const probeLocal = t.mock.fn(async () => ({ installed: false, ready: false, os: 'linux', issue: 'No local driver.' }));
  const openHome = (parentSession = 'main') => new Children(memory, registry, () => choice, () => '',
    async (text, options) => { reports.record(text, memory, options); }, warn, dir, { usage: new UsageLedger(dir), parentSession,
      allowComputer: true, builtins: () => ['mcp'], probeComputer: probeLocal,
      settings: () => ({ ...config, maxAgents, subagentLevels: 3, groupReports, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } }) });
  let home = openHome(), close = await serveHome(dir, home, () => true, warn, 500);
  const open = (shutdown?: () => void) => serveWorker(workspace, workspace, registry, warn, { builtins: () => ['mcp'], probeComputer: probeDriver, noticeMs: maxAgents === 1 ? 60 : undefined, shutdown, idleMs: 200 });
  let worker = await open();
  const catalog = createConnection(profileSocket(dir, 'remote')), connects: string[] = [];
  const idle: string[] = [], busy: string[] = [], uses: string[] = [];
  receive<CatalogEvent>(catalog, frame => { if (frame.kind === 'connect') connects.push(frame.machine); if (frame.kind === 'idle') idle.push(frame.machine); if (frame.kind === 'busy') busy.push(frame.machine); if (frame.useMemory) uses.push(frame.machine); }, warn);
  send(catalog, { kind: 'machines', machines: ['lab'] });
  const bridge = (drop?: (frame: ToWorker | ToHome) => boolean, cwd?: string) => {
    const a = createConnection(profileSocket(dir, 'remote')), b = createConnection(profileSocket(workspace, 'remote'));
    const disconnect = () => { a.destroy(); b.destroy(); };
    for (const pipe of [a, b]) pipe.on('close', disconnect).on('error', disconnect);
    send(a, { kind: 'link', machine: 'lab', cwd });
    receive<ToWorker>(a, frame => { if (drop?.(frame)) disconnect(); else send(b, frame); }, warn);
    receive<ToHome>(b, frame => { if (drop?.(frame)) disconnect(); else send(a, frame); }, warn);
    return disconnect;
  };
  t.after(async () => {
    for (const done of release.values()) done();
    catalog.destroy(); await close(); await worker.close(); await home.close(); await memory.close();
    assert.deepEqual(warnings, []);
  });
  await until(() => home.remote?.machines.includes('lab'));
  const start = async (task: string) => (await home.start([{ task }], dir, undefined, undefined, undefined, 'lab')).slice(9, 17);
  const window = async () => {
    const id = 'window01', messages: string[] = [];
    await home.adopt({ id, pid: process.pid, task: 'parent', cwd: dir, model: 'fixture', thinking: 'off' }, { announce: false });
    t.after(home.connectWindow(id, text => { messages.push(text); return true; }));
    const spawn = async (tasks: string[], adopt?: string[]) => {
      const reply = await home.start(tasks.map(task => ({ task })), dir, undefined, id, adopt, 'lab');
      return reply.slice(9).split('.')[0].split(', ');
    };
    return { messages, spawn };
  };
  return { dir, workspace, registry, choice, config, catalog, probeLocal, get home() { return home; }, window, get children() { return worker.children; }, calls, release, bridge, start, connects, idle, busy, uses, get memory() { return memory; }, reports,
    async restartHome(session?: string) {
      await close(); await home.close(); await memory.close();
      memory = new Memory(memoryDirectory(dir), async () => 'summary');
      home = openHome(session); close = await serveHome(dir, home, () => true, warn, 500);
    },
    async restart(shutdown?: () => void) { await worker.close(); worker = await open(shutdown); } };
}

async function desktop(t: TestContext) {
  const f = await setup(t);
  fakeDriver(f.workspace);
  f.config.computerUse = true;
  send(f.catalog, { kind: 'machines', machines: ['lab', 'headless'], computers: ['lab', 'unknown'] });
  await until(() => f.home.computerMachines.includes('lab'));
  assert.deepEqual(f.home.computerMachines, ['lab']);
  return f;
}

test('remote desktop needs both the catalog and a capable worker, never falling back to a normal spawn', async t => {
  const f = await desktop(t);
  for (const machine of [undefined, '@local']) await assert.rejects(f.home.computer({ task: 'local', machine }, f.dir), /No local driver.*lab/);
  await assert.rejects(f.home.computer({ task: 'remote', machine: 'headless' }, f.dir), /not ready.*headless/);
  f.config.computerLocal = false;
  const before = f.probeLocal.mock.callCount();
  assert.equal(f.home.refreshComputer(), false);
  for (const machine of [undefined, '@local']) await assert.rejects(f.home.computer({ task: 'local', machine }, f.dir), /turned off for this profile.*lab/);
  assert.equal(f.probeLocal.mock.callCount(), before);
  const start = f.home.computer({ task: 'remote', machine: 'lab' }, f.dir);
  await until(() => f.connects.length);
  f.bridge(frame => { if (frame.kind === 'ready') delete frame.computer; return false; });
  await assert.rejects(start, /older worker/);
  assert.deepEqual(f.home.computerMachines, []);
  assert.equal(f.children.history.records.size, 0);
});

test('desktop stops on Home disconnect; unrelated remote work survives, and only an explicit tell resumes it', async t => {
  const f = await desktop(t);
  f.config.computerLocal = false;
  const disconnect = f.bridge();
  const ordinary = await f.start('hold ordinary');
  const id = await f.home.computer({ task: 'hold remote', machine: 'lab' }, f.dir);
  await until(() => f.release.has('hold remote'));
  const run = f.home.history.records.get(id)!;
  assert.equal(run.cwd, f.workspace);
  assert.equal(run.computer, true);
  assert.equal(run.model, 'desktop/fixture');
  if (process.platform !== 'darwin') assert.equal(readFileSync(join(f.workspace, 'permission-mode'), 'utf8'), 'bounded');
  assert.equal(run.machine, 'lab');
  assert.ok(f.children.live(id)?.session.getActiveToolNames().includes('mcp__optchat_cua__computer'));
  await assert.rejects(f.home.computer({ task: 'second', machine: 'lab' }, f.dir), new RegExp(id));
  disconnect();
  await until(() => !f.children.live(id));
  assert.equal(f.children.history.records.get(id)?.state, 'stopped');
  assert.ok(f.children.live(ordinary));
  await assert.rejects(f.children.computer({ task: 'offline' }, f.workspace), /disabled/);
  f.bridge();
  await until(() => f.reports.ready.some(report => report.text.includes('Home connection')));
  assert.equal(f.home.history.records.get(id)?.state, 'stopped');
  await f.home.tell(id, 'hold resumed');
  await until(() => f.release.has('hold resumed'));
  send(f.catalog, { kind: 'machines', machines: ['lab'] });
  await until(() => !f.children.live(id));
  await assert.rejects(f.home.tell(id, 'try again'), /not ready/);
});

test('a Home subagent cannot send a desktop task to another machine', async t => {
  const f = await desktop(t);
  const [id] = await f.home.spawn([{ task: 'hold parent' }], f.dir);
  await until(() => f.release.has('hold parent'));
  assert.ok(!f.home.live(id)?.session.getActiveToolNames().includes('computer'));
  await assert.rejects(f.home.computer({ task: 'wrong desktop', machine: 'lab' }, f.dir, undefined, id), /Only Main and connected windows/);
  assert.equal(f.connects.length, 0);
});

test('withdrawing computer use cancels a desktop request still waiting for the first link', { timeout: 5000 }, async t => {
  const f = await desktop(t);
  for (const disable of ['profile', 'machine']) {
    f.config.computerUse = true;
    const before = f.connects.length;
    const pending = assert.rejects(f.home.computer({ task: 'not started', machine: 'lab' }, f.dir), /not ready/);
    await until(() => f.connects.length > before);
    if (disable === 'profile') { f.config.computerUse = false; f.home.refreshComputer(); }
    else send(f.catalog, { kind: 'machines', machines: ['lab'] });
    await pending;
  }
});

test('worker subagents can use their own desktop only while Home grants it', async t => {
  const f = await desktop(t);
  f.bridge();
  await until(() => f.children.computerReady);
  const parent = await f.start('drive here');
  await until(() => f.release.has('hold nested'));
  const [child] = f.children.history.descendants(parent);
  assert.ok(child.computer);
  f.config.computerUse = false;
  f.home.refreshComputer();
  await until(() => !f.children.live(child.id));
  assert.equal(f.children.computerReady, false);
  await until(() => !f.children.active);
});

test('cancelling a desktop launch releases the worker queue without dropping Home', async t => {
  const f = await desktop(t);
  fakeDriver(f.workspace, { stall: true });
  f.bridge();
  await until(() => f.idle.length);
  const initialIdle = f.idle.length;
  const abort = new AbortController();
  const start = assert.rejects(f.home.computer({ machine: 'lab', task: 'never run' }, f.dir, abort.signal), /aborted/i);
  await until(() => existsSync(join(f.workspace, 'pid')));
  abort.abort(); await start;
  await until(() => f.idle.length > initialIdle);
  await f.start('ordinary task');
  assert.equal(f.children.history.records.size, 1);
  assert.ok(f.children.computerReady);
});

test('losing Home during MCP startup cancels the pending launch', async t => {
  const f = await desktop(t);
  fakeDriver(f.workspace, { stall: true });
  const disconnect = f.bridge();
  const start = assert.rejects(f.home.computer({ machine: 'lab', task: 'never run' }, f.dir), /connection.*lost/);
  await until(() => existsSync(join(f.workspace, 'pid')));
  disconnect(); await start;
  await until(() => !f.children.active);
  assert.equal(f.calls.length, 0);
});

test('the catalog is lazy on first use, then reconnects known workers on Home restart', async t => {
  const f = await setup(t);
  const started = f.start('hold first use');
  await until(() => f.connects.length > 0);
  let version: number | undefined;
  f.bridge(frame => { if (frame.kind === 'hello') version = frame.version; return false; });
  await started;
  assert.equal(version, REMOTE_PROTOCOL);
  assert.equal(JSON.parse(readFileSync(join(f.workspace, 'context.json'), 'utf8')).generation, '.');
  await until(() => f.release.has('hold first use'));
  f.release.get('hold first use')!();
  await until(() => f.reports.ready.length && f.idle.length);
  writeFileSync(join(f.dir, 'remote-window-receipts.json'), JSON.stringify([['receipts-only', 'event']]));
  await f.restartHome();
  const catalog = createConnection(profileSocket(f.dir, 'remote')), events: string[] = [];
  t.after(() => catalog.destroy());
  receive<CatalogEvent>(catalog, frame => { events.push(frame.machine); }, assert.fail);
  send(catalog, { kind: 'machines', machines: ['unused', 'lab', 'receipts-only'] });
  await until(() => events.includes('receipts-only'));
  assert.deepEqual(events, ['lab', 'receipts-only']);
});

test('relinking updates the default folder for new spawns only, without restarting the worker', async t => {
  const f = await setup(t);
  f.bridge();
  const original = await f.start('hold original');
  await until(() => f.busy.length);
  const project = mkdtempSync(join(homedir(), 'project-'));
  const name = basename(project);
  for (const [cwd, expected] of [[name, project], [`~/${name}`, project], ['~', homedir()], [project, project], [undefined, f.workspace]] as const) {
    // Busy can also mean a fresh dispatch on the previous link. Wait for this worker's handshake.
    let ready = false;
    f.bridge(frame => { if (frame.kind === 'ready') ready = true; return false; }, cwd);
    await until(() => ready);
    const id = await f.start(`inspect ${cwd}`);
    assert.equal(f.children.history.records.get(id)?.cwd, expected);
  }
  assert.equal(f.children.history.records.get(original)?.cwd, f.workspace);
});

test('a warm remote resume sees the rebuilt view and zoom IDs together, then keeps the new prefix', async t => {
  const f = await setup(t); f.bridge();
  const id = await f.start('inspect');
  await until(() => f.reports.length && !f.children.active);
  assert.match(f.calls[0].messages[0], /first frozen view/);
  const next = `memories/${randomUUID()}`, rebuilt = new Memory(join(f.dir, next), async () => 'summary');
  rebuilt.append('user', 'renumbered zero'); await rebuilt.close();
  writeFileSync(join(f.dir, 'active-memory.json'), JSON.stringify(next));
  const replica = join(f.workspace, 'replica');
  applyMemoryDelta(replica, memoryDelta(f.dir, memoryManifest(replica)));
  await f.restartHome(); f.bridge();
  await f.home.resumeByUser(id, 'CALL zoom {"id":0}');
  await until(() => f.calls.length >= 3 && !f.children.active);
  const refreshed = f.calls[1].messages[0];
  assert.match(refreshed, /renumbered zero/); assert.doesNotMatch(refreshed, /first frozen view/);
  assert.match(f.calls[2].last, /0\+1\|user: renumbered zero/);
  f.memory.append('user', 'later in same generation');
  await f.home.tell(id, 'still warm');
  await until(() => f.calls.length >= 4);
  assert.equal(f.calls[3].messages[0], refreshed);
});

test('terminal windows release their remote children to Main on handoff or stop', async t => {
  const f = await setup(t); f.bridge();
  for (const reason of ['complete', 'disconnected', 'stop'] as const) {
    const [parent] = await f.home.spawn([{ task: `terminal ${reason}` }], f.dir, undefined, undefined, true);
    await until(() => f.home.history.records.get(parent)?.state === 'waiting');
    assert.match(f.calls.at(-1)!.system, /Remote machines attached.*lab/);
    const id = (await f.home.start([{ task: `hold ${reason}` }], f.dir, undefined, parent, undefined, 'lab')).slice(9, 17);
    assert.equal(f.children.history.records.get(id)?.homeWindow, parent);
    if (reason === 'stop') await f.home.stop(parent); else await f.home.finish(parent, reason);
    await until(() => !f.children.history.records.get(id)?.homeWindow);
    assert.equal(f.home.history.records.get(id)?.inheritedFrom, parent);
    assert.equal(f.home.history.records.get(id)?.parentId, undefined);
    await f.home.stop(id);
  }
});

test('a lost spawn reply retries one opId; a lost event ACK replays one durable report after worker restart', async t => {
  const f = await setup(t);
  await assert.rejects(f.home.start([{ task: 'wrong' }], f.dir, undefined, undefined, undefined, 'missing'), /Unknown machine/);
  const ids: string[] = []; let dropped = false;
  f.bridge(frame => { if (frame.kind === 'request') ids.push(frame.opId); return dropped = frame.kind === 'reply'; });
  const started = f.start('hold one');
  await until(() => f.release.has('hold one') && dropped && f.connects.length);
  let lost = false;
  f.bridge(frame => { if (frame.kind === 'request') ids.push(frame.opId); return lost = frame.kind === 'ack'; });
  const id = await started;
  assert.equal(ids.length, 2); assert.equal(ids[0], ids[1]);
  assert.equal(f.calls.length, 1); assert.match(f.calls[0].messages.join(''), /first frozen view/);
  assert.equal(f.home.remoteActive, true);
  assert.equal(readRuns(f.dir)[0].machine, 'lab'); assert.equal(readRuns(f.dir)[0].id, id);
  assert.equal(readRuns(f.dir)[0].cwd, f.workspace);
  f.release.get('hold one')!();
  await until(() => lost && !f.children.active);
  assert.equal(f.reports.ready.length, 1);
  await f.restart(); f.bridge();
  await until(() => JSON.parse(readFileSync(join(f.workspace, 'outbox.json'), 'utf8')).ackedSeq === 1);
  assert.equal(f.reports.ready.length, 1); assert.match(f.reports.ready[0].text, /finished hold one/);
  assert.equal(f.home.remoteActive, false);
  f.memory.append('user', 'second frozen view'); await f.start('two');
  await until(() => f.reports.ready.length === 2);
  assert.match(f.calls.at(-1)!.messages.join(''), /second frozen view/);
});

test('offline parent notice, bounded tell retry, paged zoom, independent limits and stop/delete over a bridge', async t => {
  const f = await setup(t, 1);
  const disconnect = f.bridge();
  const id = await f.start('hold remote');
  const inbox: string[] = [], window = await connectWindow(f.workspace, event => inbox.push(event.text), () => {});
  t.after(() => window.close());
  await window.request('register', JSON.stringify({ id: 'chat', pid: process.pid, task: 'chat', cwd: f.workspace, model: 'fixture', thinking: 'off', receives: true }));
  await until(() => f.release.has('hold remote'));
  await assert.rejects(f.start('over'), /Profile limit/);
  assert.ok((await f.home.spawn([{ task: 'hold here' }], f.dir))[0]);
  const transcript = runTranscript(f.children.transcript(id)!);
  assert.deepEqual(await f.home.page(id, { offset: 2, limit: 8 }), { page: `${transcript.slice(2, 10)}\n[characters 2-10 of ${transcript.length}; go on with offset 10]` });
  disconnect();
  await until(() => f.children.history.records.get(id)?.guidance.some(g => g.text === OFFLINE));
  assert.equal(f.home.remoteActive, true);
  await assert.rejects(f.home.tell(id, 'not delivered'), /offline or unreachable/);
  await assert.rejects(f.home.interrupt(id), /offline or unreachable/);
  await assert.rejects(f.home.resumeByUser(id, '  '), /Message is empty/);
  const controller = new AbortController(), waiting = f.home.page(id, {}, controller.signal);
  controller.abort(); await assert.rejects(Promise.resolve(waiting), { name: 'AbortError' });
  const cancel = new AbortController();
  const cancelled = f.home.tell(id, 'cancelled', 'manager', undefined, cancel.signal);
  cancel.abort(); await assert.rejects(cancelled, { name: 'AbortError' });
  const tell = f.home.tell(id, 'delivered once');
  await delay(20); f.bridge(); await tell;
  assert.deepEqual(f.children.history.records.get(id)?.guidance.map(g => g.text), [OFFLINE, 'delivered once']);
  assert.deepEqual(inbox, [], 'the offline notice is only for background agents');
  await window.request('handoff', 'Done');
  await f.home.stop(id); await until(() => !f.home.remoteActive);
  assert.equal(f.home.history.records.get(id)?.state, 'stopped');
  await f.home.remove(id); assert.equal(f.home.history.records.has(id), false); assert.equal(f.children.history.records.has(id), false);
});

test('remote descendants and adopt stay on the worker, with changes projected to Home', async t => {
  const f = await setup(t);
  f.bridge(); const root = await f.start('hold parent');
  const [child] = await f.children.spawn([{ task: 'hold nested' }], f.workspace, undefined, root);
  const coordinator = (await f.children.start([{ task: 'hold coordinator' }], f.workspace, undefined, root, [child])).slice(9, 17);
  await until(() => f.home.history.records.get(child)?.parentId === coordinator);
  assert.equal(f.home.history.records.get(coordinator)?.parentId, root);
  assert.equal(f.home.history.records.get(child)?.depth, 3);
  await assert.rejects(f.children.start([{ task: 'too deep' }], f.workspace, undefined, child), /depth limit/);
  await assert.rejects(f.home.start([{ task: 'manage' }], f.dir, undefined, undefined, [child]), /runs on lab/);
  await f.home.stop(root); await until(() => !f.home.remoteActive);
  assert.equal(f.children.working.length, 0);
});

test('grouped worker results wait for siblings and survive a disconnected finish in spawn order', async t => {
  const f = await setup(t, 2, true);
  const disconnect = f.bridge();
  await f.home.start([{ task: 'hold first' }, { task: 'second' }], f.dir, undefined, undefined, undefined, 'lab');
  await until(() => f.children.working.length === 1 && f.release.has('hold first'));
  assert.equal(f.reports.length, 0);
  disconnect(); f.release.get('hold first')!();
  await until(() => !f.children.active);
  f.bridge(); await until(() => f.reports.length === 1);
  assert.match(f.reports.ready[0].text, /finished hold first.*second/s);
  assert.equal(f.reports.ready[0].count, 2);
});

test('Home asks for a new link after spawn without another call and waits for the final ACK before idle', async t => {
  const f = await setup(t);
  const disconnect = f.bridge();
  const id = await f.start('hold overnight');
  await until(() => f.release.has('hold overnight'));
  const before = f.connects.length, priorIdle = f.idle.length;
  disconnect(); await until(() => f.connects.length > before);
  f.release.get('hold overnight')!(); await until(() => !f.children.active);
  assert.equal(f.reports.length, 0);
  let dropped = false;
  f.bridge(frame => { if (frame.kind !== 'ack') return false; dropped = true; return true; });
  await until(() => dropped && f.connects.length > before + 1);
  assert.equal(f.idle.length, priorIdle);
  f.bridge(); await until(() => f.idle.length > priorIdle);
  assert.equal(f.reports.length, 1);
  assert.match(f.reports.ready[0].text, /finished hold overnight/);
  assert.deepEqual(f.uses, ['lab']); // Neither reconnect nor the lost ACK requested a second copy.
  assert.equal(f.home.history.records.get(id)?.state, 'completed');
});

test('a reconnect reports ready even when busy and a slow recovered handoff does not block new work', async t => {
  const f = await setup(t);
  const drop = f.bridge();
  await until(() => f.idle.length);
  drop();
  queueWindow(f.workspace, { id: 'queued', pid: process.pid, cwd: f.workspace, reason: 'disconnected', task: 'hold summary', model: 'fixture', thinking: 'off' });
  await f.restart();
  await until(() => f.release.has('hold summary'));
  try {
    f.bridge();
    await until(() => f.busy.length);
    assert.deepEqual(f.uses, []); // Recovering a handoff must not undo a deletion.
    const started = f.start('new work');
    await until(() => f.calls.some(sent => sent.last.endsWith('new work')));
    await started;
  } finally { f.release.get('hold summary')!(); }
  await until(() => f.idle.length > 1);
  assert.deepEqual(f.uses, ['lab']); // Explicit spawn even on an already busy link.
  assert.ok(f.reports.ready.some(report => report.text.includes('finished hold summary')));
});

test('a slow live tell may exceed the reconnect deadline; zoom does not wait behind it', async t => {
  const f = await setup(t); f.bridge();
  const id = await f.start('hold slow');
  const tell = f.children.tell.bind(f.children), release = Promise.withResolvers<void>();
  const slow = t.mock.method(f.children, 'tell', async (...args: Parameters<typeof tell>) => { await release.promise; return tell(...args); });
  const sent = f.home.tell(id, 'direct', 'user');
  try {
    await until(() => slow.mock.callCount() === 1);
    const page = await f.home.page(id, { limit: 8 }, AbortSignal.timeout(3000));
    assert.ok(page && 'page' in page);
    await delay(550);
  } finally { release.resolve(); }
  await sent;
  await until(() => f.memory.root.some(entry => entry.kind === 'user' && f.memory.text(entry.i).includes('Direct guidance')));
  assert.equal(slow.mock.callCount(), 1);
});

test('an app attached through Home can pause, guide and resume a remote agent as the user', async t => {
  const f = await setup(t); f.bridge();
  const id = await f.start('hold pause');
  const close = await serveWindows(f.dir, f.home, () => true, async () => {});
  const agent = await attachAgent(f.dir, id, () => {});
  try {
    await until(() => f.release.has('hold pause'));
    assert.equal(await agent.interrupt(), 'paused');
    await until(() => f.home.history.records.get(id)?.state === 'paused');
    await agent.say('finish now');
    await until(() => f.home.history.records.get(id)?.state === 'completed');
    await agent.resume('hold user resume');
    await until(() => f.release.has('hold user resume'));
    assert.equal(f.children.history.records.get(id)?.guidance.at(-1)?.from, 'user');
    assert.ok(f.calls.at(-1)?.messages.join('').includes('finish now'));
    await agent.stop();
  } finally { agent.close(); await close(); }
});

test('remote interrupt and stop acknowledge the abort without blocking the next command', async t => {
  const f = await setup(t); f.bridge();
  const id = await f.start('hold stubborn');
  await until(() => f.release.has('hold stubborn'));
  const session = f.children.live(id)!.session, gate = Promise.withResolvers<void>();
  const abort = t.mock.method(session, 'abort', () => gate.promise);
  try {
    const commands = (async () => {
      assert.equal(await f.home.interrupt(id), 'paused');
      await f.home.stop(id);
      await f.start('unrelated');
    })();
    await until(() => f.calls.some(call => call.last.endsWith('unrelated')));
    await commands;
    assert.equal(abort.mock.callCount(), 2);
  } finally { abort.mock.restore(); gate.resolve(); await session.abort(); }
});

test('an attached view follows an external remote resume and rejects another resume while active', async t => {
  const f = await setup(t); f.bridge();
  const id = await f.start('finish');
  await until(() => f.home.history.records.get(id)?.sessionFile);
  const close = await serveWindows(f.dir, f.home, () => true, async () => {});
  const events: string[] = [];
  const agent = await attachAgent(f.dir, id, e => events.push(e.live?.state ?? e.name));
  try {
    await until(() => events.includes('finished'));
    await f.home.tell(id, 'hold externally resumed');
    await until(() => events.includes('running'));
    await assert.rejects(agent.resume('oops'), /running, so say/);
    await agent.say('visible');
    assert.equal(f.children.history.records.get(id)?.guidance.at(-1)?.text, 'visible');
  } finally { agent.close(); await close(); }
});

test('an attached remote agent propagates worker refusal instead of acknowledging stop locally', async t => {
  const f = await setup(t); f.bridge();
  const id = await f.start('hold stop');
  const close = await serveWindows(f.dir, f.home, () => true, async () => {});
  const agent = await attachAgent(f.dir, id, () => {});
  const stop = t.mock.method(f.children, 'stop', async () => { throw new Error('Worker could not stop'); });
  try { await assert.rejects(agent.stop(), /Worker could not stop/); }
  finally { stop.mock.restore(); agent.close(); await close(); }
});

test('a remote root adopted from a window is a peer of its new coordinator’s children', async t => {
  const f = await setup(t); f.bridge();
  const window = await f.window();
  const [one] = await window.spawn(['hold one']);
  const [boss] = await window.spawn(['hold boss'], [one]);
  const [two] = await f.children.spawn([{ task: 'hold two' }], f.workspace, undefined, boss);
  const adopted = f.children.history.records.get(one)!;
  assert.equal(adopted.homeWindow, undefined);
  assert.ok(isSibling(adopted, f.children.history.records.get(two)!));
  assert.ok(f.children.transcript(one, two));
});

test('a lost window release is repaired by the next worker snapshot before Main adopts the root', async t => {
  const f = await setup(t);
  let dropped = false;
  f.bridge(frame => dropped = frame.kind === 'release');
  const window = await f.window();
  const [id] = await window.spawn(['hold survivor']);
  await f.home.endRemote('window01', 'complete', { text: 'done' });
  assert.equal(f.home.history.records.get(id)!.parentId, undefined);
  await until(() => dropped);
  assert.equal(f.children.live(id)!.info.homeWindow, 'window01');
  f.bridge();
  const reply = await f.home.start([{ task: 'hold boss' }], f.dir, undefined, undefined, [id], 'lab');
  assert.equal(f.home.history.records.get(id)!.parentId, reply.slice(9, 17));
  assert.equal(readRuns(f.workspace).find(run => run.id === id)!.homeWindow, undefined);
});

test('remote updates and results identify the window that handed the agent to Main', async t => {
  const f = await setup(t); f.bridge();
  const window = await f.window();
  const [id] = await window.spawn(['hold survivor']);
  f.home.markCompleting('window01');
  await until(() => f.release.has('hold survivor') && !f.children.live(id)!.info.homeWindow);
  const tool = f.children.live(id)!.session.agent.state.tools.find(t => t.name === 'tell_parent')!;
  await tool.execute('update', { message: 'Still working.' });
  f.release.get('hold survivor')!();
  await until(() => f.reports.ready.length === 2);
  const [update, result] = f.reports.ready;
  assert.match(update.text, new RegExp(`^\\[${id}\\] Message from subagent.*Still working.*connected window window01`, 's'));
  assert.match(result.text, new RegExp(`^\\[${id}\\] finished hold survivor.*connected window window01`, 's'));
  assert.deepEqual(window.messages, []);
});

test('a grouped window report still belongs to the window after deleting its first child', async t => {
  const f = await setup(t, 2, true); f.bridge();
  const window = await f.window();
  const [first] = await window.spawn(['hold deleted', 'hold second']);
  await until(() => f.release.has('hold second'));
  await f.home.remove(first);
  assert.equal(f.children.history.records.has(first), false);
  f.release.get('hold second')!();
  await until(() => window.messages.length || f.reports.length);
  assert.equal(f.reports.length, 0);
  assert.match(window.messages[0], /Deleted by the user.*finished hold second/s);
});

test('an idle worker stays up for Home and even an empty window, but not for a socket probe', async t => {
  const f = await setup(t), shutdown = t.mock.fn();
  await f.restart(shutdown);
  const disconnect = f.bridge();
  await until(() => f.idle.length);
  await delay(300);
  assert.equal(shutdown.mock.callCount(), 0);
  disconnect();
  const window = await connectWindow(f.workspace, () => {}, () => {});
  await window.request('list-agents');
  await delay(300);
  assert.equal(shutdown.mock.callCount(), 0);
  const probe = createConnection(profileSocket(f.workspace, 'remote'));
  await once(probe, 'connect');
  window.close();
  try { await until(() => shutdown.mock.callCount() === 1); }
  finally { probe.destroy(); }
});

test('a disconnected worker finishes offline before exiting and replays its durable report on restart', async t => {
  const f = await setup(t), shutdown = t.mock.fn();
  await f.restart(shutdown);
  const disconnect = f.bridge();
  await f.start('hold overnight');
  await until(() => f.release.has('hold overnight'));
  disconnect();
  await delay(300);
  assert.equal(shutdown.mock.callCount(), 0);
  f.release.get('hold overnight')!();
  await until(() => shutdown.mock.callCount() === 1);
  assert.equal(f.reports.length, 0);
  await f.restart(); f.bridge();
  await until(() => f.idle.length && f.reports.ready.length);
  assert.match(f.reports.ready[0].text, /finished hold overnight/);
  assert.equal(f.calls.length, 1);
});

test('a disconnected worker drains accepted operations even without a running child', async t => {
  const f = await setup(t), shutdown = t.mock.fn(), release = Promise.withResolvers<void>();
  await f.restart(shutdown);
  const pending = t.mock.method(f.children, 'interrupt', async () => { await release.promise; return 'paused' as const; });
  const socket = createConnection(profileSocket(f.workspace, 'remote'));
  send(socket, { kind: 'hello', version: REMOTE_PROTOCOL });
  send(socket, { kind: 'request', opId: 'slow', operation: { action: 'interrupt', id: 'test' } });
  try {
    await until(() => pending.mock.callCount());
    socket.destroy();
    await delay(300);
    assert.equal(shutdown.mock.callCount(), 0);
  } finally { release.resolve(); }
  await until(() => shutdown.mock.callCount() === 1);
  assert.equal(JSON.parse(readFileSync(join(f.workspace, 'operations', 'slow.json'), 'utf8')).text, 'paused');
});

test('the worker socket stays bound but refuses new work until child shutdown finishes', async t => {
  const f = await setup(t);
  const drain = Promise.withResolvers<void>(), close = f.children.close.bind(f.children);
  const closing = t.mock.method(f.children, 'close', async () => { await drain.promise; await close(); });
  const restart = f.restart();
  try {
    await until(() => closing.mock.callCount());
    const socket = createConnection(profileSocket(f.workspace, 'remote'));
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => { socket.destroy(); resolve(); });
    });
  } finally { drain.resolve(); await restart; }
  f.bridge(); await f.start('back'); await until(() => f.reports.length);
});

test('oversized runs cannot block ready; delivered guidance stays on the worker', async t => {
  const f = await setup(t), text = 'x'.repeat(4_100_000), id = 'ba5eba11';
  const run = { id, task: 'task', cwd: f.workspace, model: 'fixture', thinking: 'off', state: 'completed' as const,
    started: 1, depth: 1, parentSession: '', guidance: [{ state: 'delivered' as const, date: 1, text }] };
  f.children.history.save(run);
  f.bridge(); await until(() => f.idle.length);
  assert.deepEqual(f.home.history.records.get(id)?.guidance, []);
  f.children.history.save({ ...run, report: text, handoff: { reason: 'complete', text } });
  await until(() => f.home.history.records.get(id)?.report);
  assert.match(f.home.history.records.get(id)?.handoff?.text ?? '', /zoom/);
  assert.equal(readRuns(f.workspace).find(r => r.id === id)?.report?.length, text.length);
  await f.start('still linked');
});

test('unknown worker commands fail explicitly and only old operation receipts are pruned', async t => {
  const f = await setup(t), socket = createConnection(profileSocket(f.workspace, 'remote'));
  const reply = Promise.withResolvers<string>();
  receive<ToHome>(socket, frame => {
    if (frame.kind === 'ready') socket.write(JSON.stringify({ kind: 'request', opId: 'unknown', operation: { action: 'other' } }) + '\n');
    if (frame.kind === 'reply') reply.resolve('error' in frame ? frame.error : 'unexpected success');
  }, reply.reject);
  send(socket, { kind: 'hello', version: REMOTE_PROTOCOL });
  try { assert.match(await reply.promise, /Unknown worker operation/); } finally { socket.destroy(); }
  const old = join(f.workspace, 'operations', 'old.json');
  writeFileSync(old, '{}'); utimesSync(old, 1, 1);
  await f.restart();
  assert.ok(!existsSync(old) && existsSync(join(f.workspace, 'operations', 'unknown.json')));
});

test('a paused bridge drains a multi-megabyte reconnect snapshot before ready', { timeout: 15_000 }, async t => {
  const f = await setup(t);
  const records = f.children.history.records;
  for (let i = 0; i < 100; i++) {
    const id = i.toString(16).padStart(8, '0');
    records.set(id, { id, task: 'archived', report: 'x'.repeat(80_000), cwd: f.workspace, model: 'fixture', thinking: 'off',
      state: 'completed', started: i, depth: 1, guidance: [], parentSession: '' });
  }
  const socket = createConnection(profileSocket(f.workspace, 'remote'));
  const ready = Promise.withResolvers<string[]>(), seen: string[] = [];
  socket.on('error', ready.reject).on('close', () => ready.reject(new Error('Link closed before ready')));
  receive<ToHome>(socket, frame => {
    if (frame.kind === 'run') seen.push(frame.run.id);
    if (frame.kind === 'ready') ready.resolve(frame.ids);
  }, ready.reject);
  socket.pause(); send(socket, { kind: 'hello', version: REMOTE_PROTOCOL });
  const resume = setTimeout(() => socket.resume(), 150);
  try {
    assert.deepEqual(await ready.promise, [...records.keys()]);
    assert.deepEqual(seen, [...records.keys()]);
  } finally { clearTimeout(resume); socket.destroy(); }
});

test('repeated failed handshakes share a single offline tell deadline', async t => {
  const f = await setup(t), disconnect = f.bridge();
  const id = await f.start('hold unreachable'), before = f.connects.length;
  disconnect(); await until(() => f.connects.length > before);
  const started = Date.now();
  const elapsed = assert.rejects(f.home.tell(id, 'not sent'), /offline or unreachable/).then(() => Date.now() - started);
  // The fixture's reachability budget is 500ms. These links never make it past hello.
  for (let i = 0; i < 6; i++) {
    await delay(100);
    const link = createConnection(profileSocket(f.dir, 'remote'));
    send(link, { kind: 'link', machine: 'lab' });
    await new Promise<void>((resolve, reject) => {
      link.once('error', reject).once('data', () => { link.destroy(); resolve(); });
    });
  }
  const ms = await elapsed;
  assert.ok(ms >= 450 && ms < 950, `tell timed out after ${ms}ms`);
});

test('workers check the profile default against their own credentials, including async discovery', async t => {
  const f = await setup(t); f.bridge();
  f.registry.registerProvider('locked', { ...fixtureProvider(), apiKey: undefined });
  f.choice.provider = 'locked';
  await assert.rejects(f.start('no login'), /Subagent model unavailable: locked\/fixture\. Models you can use: .*fixture\/fixture/);
  assert.equal(f.children.history.records.size, 0);
  assert.equal(f.reports.length, 0);
  // Simulate a stale snapshot. The fixture's configured key still resolves on demand.
  t.mock.method(f.registry, 'hasConfiguredAuth', () => false);
  f.choice.provider = 'fixture';
  const id = await f.start('discovered');
  await until(() => f.home.history.records.get(id)?.state === 'completed');
});

test('a failure before the first turn zooms as metadata and never schedules a transcript pull, even on reconnect', async t => {
  const f = await setup(t), pulls: string[] = [];
  const observe = (frame: ToWorker | ToHome) => { if (frame.kind === 'pull') pulls.push(frame.id); return false; };
  const disconnect = f.bridge(observe);
  t.mock.method(AgentSession.prototype, 'prompt', async () => { throw new Error('failed before turn one'); });
  const id = await f.start('no transcript');
  await until(() => f.reports.length && !f.children.active);
  const [run] = readRuns(f.workspace);
  assert.equal(run.state, 'failed'); assert.equal(run.sessionFile, undefined);
  const local = await f.children.page(id, {});
  assert.match(local!.page, /No conversation was recorded.*failed.*Report: .*failed before turn one/s);
  assert.deepEqual(await f.home.page(id, {}), local);
  disconnect();
  // Old workers saved the reserved filename on failed runs. Home already knows this result but has no copy.
  writeFileSync(join(f.workspace, 'runs', `${id}.optchat.json`), JSON.stringify({ ...run, sessionFile: 'never-created.jsonl' }));
  await f.restart();
  const sent: string[] = [];
  f.bridge(frame => { if (frame.kind === 'run') sent.push(frame.run.id); return observe(frame); });
  assert.deepEqual(await f.home.page(id, {}), local);
  assert.deepEqual(sent, []); assert.deepEqual(pulls, []);
});

test('a transcript that disappears between projection and pull ends without a warning or a phantom copy', async t => {
  const f = await setup(t), pulls: string[] = [];
  let finished = false;
  f.bridge(frame => {
    if (frame.kind === 'pull') {
      pulls.push(frame.id);
      rmSync(f.children.history.records.get(frame.id)!.sessionFile!);
    }
    if (frame.kind === 'transcript' && !frame.data) finished = true;
    return false;
  });
  const id = await f.start('removed after projection');
  await until(() => finished && !f.home.remoteActive);
  assert.deepEqual(pulls, [id]);
  assert.equal(f.home.history.records.get(id)?.sessionFile, undefined);
});

test('a provider failure after turn one starts keeps the real transcript for offline zoom', async t => {
  const f = await setup(t), disconnect = f.bridge();
  const id = await f.start('fail after turn starts');
  await until(() => f.home.history.records.get(id)?.sessionFile);
  disconnect();
  assert.equal(f.home.history.records.get(id)?.state, 'failed');
  assert.match((await f.home.page(id, {}))!.page, /user\|.*fail after turn starts.*echo\|Agent error: fixture provider failed/s);
});

test('finished runs zoom offline across Home restarts; resume refreshes the copy and charges each turn once', async t => {
  const f = await setup(t); f.bridge();
  const id = await f.start('first task'), copy = join(f.dir, 'runs', 'remote', `${id}.jsonl`);
  await until(() => f.home.history.records.get(id)?.sessionFile === copy);
  const orphan = `${copy}.${randomUUID()}.part`;
  writeFileSync(orphan, 'interrupted download');
  const first = new UsageLedger(f.dir).entries;
  assert.equal(first.length, 1);
  assert.equal(first[0].role, 'subagent'); assert.equal(first[0].session, 'main'); assert.equal(first[0].runId, id);
  await f.restartHome('next session');
  assert.equal(existsSync(orphan), false);
  const [zoom] = memoryTools(() => f.memory, (id, page, signal) => f.home.page(id, page, signal));
  const chat = async () => textContent((await zoom.execute('', { id }, AbortSignal.timeout(1000))).content);
  assert.match(await chat(), /talk\|Reply: .*first task/s);
  const pulls: string[] = [];
  const disconnect = f.bridge(frame => { if (frame.kind === 'pull') pulls.push(frame.id); return false; });
  await f.home.tell(id, 'hold again');
  await until(() => f.release.has('hold again'));
  assert.equal(f.home.history.records.get(id)?.sessionFile, undefined);
  assert.ok('page' in (await f.home.page(id, {}))!);
  f.release.get('hold again')!();
  await until(() => f.home.history.records.get(id)?.sessionFile === copy);
  disconnect();
  assert.deepEqual(pulls, [id]);
  assert.match(await chat(), /first task.*finished hold again/s);
  const ledger = new UsageLedger(f.dir);
  assert.deepEqual(ledger.entries.map(entry => entry.session), ['main', 'next session']);
  assert.deepEqual(ledger.entries[0], first[0]);
  let lost = false;
  f.bridge(frame => lost = frame.kind === 'deleted');
  const deletion = f.home.remove(id);
  await until(() => lost);
  f.bridge(); await deletion;
  assert.equal(existsSync(copy), false); assert.equal(readRuns(f.dir).length, 0);
});

test('transcript pulls stage bytes on disk, discard failed and superseded copies, and drain to the next pull', async t => {
  const f = await setup(t), socket = new Socket(), warnings: string[] = [];
  t.mock.method(socket, 'write', () => true);
  const pulls = new TranscriptPulls(socket, f.home, message => warnings.push(message));
  const dir = join(f.dir, 'runs', 'remote'), parts = () => readdirSync(dir).filter(name => name.endsWith('.part'));
  const start = (id: string) => {
    const run = f.home.project('lab', { id, task: id, cwd: f.workspace, model: 'fixture', thinking: 'off', state: 'completed',
      started: 1, ended: 2, depth: 1, guidance: [], parentSession: 'main' });
    pulls.observe(run); pulls.next();
    return run;
  };
  const chunk = (id: string, text: string) => pulls.receive({ kind: 'transcript', id, data: Buffer.from(text).toString('base64') });
  const end = (id: string, error?: string) => pulls.receive({ kind: 'transcript', id, error });
  start('error'); start('drop');
  const resumed = start('resume');
  start('empty'); start('publish'); start('ok'); start('lost');
  chunk('error', 'partial');
  assert.equal(readFileSync(join(dir, parts()[0]), 'utf8'), 'partial');
  assert.equal(existsSync(join(dir, 'error.jsonl')), false);
  end('error', 'worker read failed');
  assert.match(warnings.shift()!, /worker read failed/);
  assert.deepEqual(parts(), []);
  chunk('drop', 'partial'); pulls.drop('drop'); chunk('drop', 'late');
  assert.deepEqual(parts(), []);
  end('drop');
  chunk('resume', 'earlier finish'); f.home.history.save({ ...resumed, ended: 3 }); end('resume');
  chunk('empty', ''); end('empty');
  const fail = t.mock.method(f.home, 'keepRemoteTranscript', () => { throw new Error('rename failed'); });
  chunk('publish', 'complete'); end('publish');
  fail.mock.restore();
  assert.match(warnings.shift()!, /rename failed/);
  assert.deepEqual(parts(), []);
  chunk('ok', 'one'); chunk('ok', 'two'); end('ok');
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.jsonl')), ['ok.jsonl']);
  assert.equal(readFileSync(f.home.history.records.get('ok')!.sessionFile!, 'utf8'), 'onetwo');
  chunk('lost', 'partial');
  const closed = once(socket, 'close'); socket.destroy(); await closed;
  assert.deepEqual(parts(), []);
  assert.deepEqual(warnings, []);
});

test('reconnect catches up a large finished transcript after a broken transfer; a missing worker record does not delete it', async t => {
  const f = await setup(t), id = 'large', file = join(f.workspace, 'large.jsonl');
  const charge = (id: string) => JSON.stringify({ type: 'usage', id, timestamp: new Date().toISOString(), usage: emptyUsage() });
  const data = [charge('first'), JSON.stringify({ type: 'message', id: 'big', timestamp: new Date().toISOString(),
    message: { role: 'toolResult', content: [{ type: 'text', text: '🌍'.repeat(1_200_000) }],
      timestamp: Date.now(), usage: emptyUsage() } }), charge('last')].join('\n');
  writeFileSync(file, data);
  f.children.history.save({ id, task: 'large', cwd: f.workspace, model: 'fixture', thinking: 'off', state: 'completed',
    started: 1, ended: 2, depth: 1, guidance: [], parentSession: 'main', sessionFile: file });
  const before = f.connects.length;
  let dropped = false;
  f.bridge(frame => dropped = frame.kind === 'transcript' && !!frame.data);
  await until(() => dropped && f.connects.length > before);
  assert.equal(f.home.history.records.get(id)?.sessionFile, undefined);
  const disconnect = f.bridge();
  await until(() => f.home.history.records.get(id)?.sessionFile);
  const copy = f.home.history.records.get(id)!.sessionFile!;
  assert.equal(readFileSync(copy, 'utf8'), data);
  assert.deepEqual(new UsageLedger(f.dir).entries.map(e => e.model), ['session overhead', 'tool usage (model unavailable)', 'session overhead']);
  disconnect(); f.children.history.records.delete(id);
  const idle = f.idle.length;
  f.bridge(); await until(() => f.idle.length > idle);
  assert.equal(readRuns(f.dir)[0].sessionFile, copy);
  assert.equal(readFileSync(copy, 'utf8'), data);
  await f.home.remove(id);
  assert.equal(existsSync(copy), false); assert.equal(readRuns(f.dir).length, 0);
});

test('deleting a parent also removes a finished descendant only Home still has', async t => {
  const f = await setup(t); f.bridge();
  const parent = await f.start('hold parent');
  const [child] = await f.children.spawn([{ task: 'finished child' }], f.workspace, undefined, parent);
  await until(() => f.home.history.records.get(child)?.sessionFile);
  const copy = f.home.history.records.get(child)!.sessionFile!;
  f.children.history.records.delete(child);
  await f.home.remove(parent);
  assert.equal(existsSync(copy), false); assert.equal(readRuns(f.dir).length, 0);
});

test('a worker window can finish offline, transfer its child to Main and sync just its own conversation and usage', async t => {
  const f = await setup(t), id = 'window02', session = join(f.workspace, 'reused.jsonl');
  const answer = (id: string, time: number) => ({ type: 'message', id, timestamp: new Date(time).toISOString(), message: {
    role: 'assistant', content: [{ type: 'text', text: id }], timestamp: time, model: 'fixture', provider: 'fixture', usage: { ...emptyUsage(), output: 27 } } });
  writeFileSync(session, [answer('previous', 10), answer('current', 30)].map(entry => JSON.stringify(entry)).join('\n'));
  const disconnect = f.bridge();
  await until(() => f.idle.length);
  const inbox: string[] = [], window = await connectWindow(f.workspace, event => inbox.push(event.text), () => {});
  t.after(() => window.close());
  const actions = await window.request('register', JSON.stringify({ id, pid: process.pid, task: 'request', cwd: f.workspace, session, after: 20, model: 'fixture', thinking: 'off', receives: true }));
  assert.doesNotMatch(actions!, /spawn-machine/);
  await assert.rejects(window.request('spawn-machine', JSON.stringify({ tasks: [{ task: 'wrong' }], machine: 'lab' }), f.workspace));
  await until(() => f.idle.length > 1 && f.reports.length);
  assert.ok(f.reports.ready[0].quiet);
  const projected = readRuns(f.dir)[0];
  assert.ok(projected.connected && projected.machine === 'lab' && !projected.window && !projected.sessionFile);
  assert.deepEqual(f.home.ids, []); assert.equal(f.home.remoteActive, false);
  await until(() => f.home.openWindows[0]?.id === id);
  await assert.rejects(f.home.remove(id), /connected window/);
  assert.match(await f.home.tell(id, 'news'), /sent/);
  await until(() => inbox.some(text => text.includes('news')));
  assert.deepEqual(await f.home.page(id, {}), { page: 'talk|current\n[characters 0-12 of 12]' });
  const child = (await window.request('spawn', JSON.stringify([{ task: 'hold survivor' }]), f.workspace))!.slice(9, 17);
  await until(() => f.release.has('hold survivor') && f.home.history.records.get(child)?.parentId === id);
  disconnect();
  await until(() => !f.home.openWindows.length);
  await window.request('tell-main', 'progress', undefined, { from: 'agent' });
  await window.request('completing');
  await window.request('handoff', 'Finished.');
  assert.equal(f.children.live(child)?.info.inheritedFrom, id);
  assert.equal(f.reports.length, 1);
  const drop = f.bridge();
  await until(() => f.home.history.records.get(id)?.sessionFile && f.reports.length === 3);
  assert.match(f.reports.ready[1].text, /Connected agent message: progress/);
  assert.equal(f.home.history.records.get(child)?.parentId, undefined);
  await assert.rejects(f.home.tell(id, 'after'), /cannot be resumed/);
  drop();
  assert.deepEqual(await f.home.page(id, {}), { page: 'talk|current\n[characters 0-12 of 12]' });
  assert.equal(runTranscript(f.home.transcript(id)!), 'talk|current');
  assert.doesNotMatch(readFileSync(f.home.history.records.get(id)!.sessionFile!, 'utf8'), /previous/);
  const ledger = new UsageLedger(f.dir);
  assert.deepEqual(ledger.entries.map(e => e.id), [`entry:current:${new Date(30).toISOString()}`]);
  assert.equal(ledger.entries[0].usage.output, 27);
  assert.match(f.reports.ready[2].text, /zoom\("window02"\)/);
  assert.ok(!f.reports.ready[2].text.includes(f.workspace));
});

test('contact intent survives a restart before the first projection and clears only after idle', async t => {
  const f = await setup(t), contacts = join(f.dir, 'remote-contacts.json');
  const started = assert.rejects(f.start('hold first report'), /Home is closing/);
  await until(() => f.connects.length > 0);
  f.bridge(frame => frame.kind === 'run');
  await until(() => f.release.has('hold first report'));
  assert.equal(f.home.history.records.size, 0);
  assert.deepEqual(JSON.parse(readFileSync(contacts, 'utf8')), ['lab']);
  f.release.get('hold first report')!();
  await until(() => !f.children.active);
  await f.restartHome();
  await started;
  const catalog = createConnection(profileSocket(f.dir, 'remote')), events: CatalogEvent[] = [];
  t.after(() => catalog.destroy());
  receive<CatalogEvent>(catalog, frame => { events.push(frame); }, assert.fail);
  send(catalog, { kind: 'machines', machines: ['unused', 'lab'] });
  await until(() => events.some(e => e.kind === 'connect' && e.machine === 'lab'));
  assert.deepEqual(events.map(e => `${e.kind}:${e.machine}`), ['connect:lab']);
  f.bridge();
  await until(() => f.reports.ready.length === 1 && events.some(e => e.kind === 'idle' && e.machine === 'lab'));
  assert.match(f.reports.ready[0].text, /finished hold first report/);
  assert.deepEqual(JSON.parse(readFileSync(contacts, 'utf8')), []);
});

test('failed handshakes on an unused machine do not invite retries', async t => {
  const f = await setup(t), contacts = join(f.dir, 'remote-contacts.json');
  const catalog = createConnection(profileSocket(f.dir, 'remote')), events: CatalogEvent[] = [];
  t.after(() => catalog.destroy());
  receive<CatalogEvent>(catalog, frame => { events.push(frame); }, assert.fail);
  send(catalog, { kind: 'machines', machines: ['unused', 'lab'] });
  await until(() => f.home.remote?.machines.includes('unused'));
  const link = createConnection(profileSocket(f.dir, 'remote'));
  send(link, { kind: 'link', machine: 'unused' });
  await new Promise<void>((resolve, reject) => {
    link.once('error', reject).once('data', () => { link.destroy(); resolve(); });
  });
  await delay(100);
  assert.deepEqual(events.filter(e => e.machine === 'unused'), []);

  assert.ok(!existsSync(contacts));
});

test('tell and resume persist contact intent before sending', async t => {
  const f = await setup(t), contacts = join(f.dir, 'remote-contacts.json');
  const seenAtSend: Record<string, string[]> = {};
  const disconnect = f.bridge(frame => {
    if (frame.kind === 'request' && (frame.operation.action === 'tell' || frame.operation.action === 'resume')) {
      seenAtSend[frame.operation.action] = JSON.parse(readFileSync(contacts, 'utf8'));
    }
    return false;
  });
  const id = await f.start('finish once');
  await until(() => f.reports.ready.length === 1 && JSON.parse(readFileSync(contacts, 'utf8')).length === 0);
  assert.deepEqual(JSON.parse(readFileSync(contacts, 'utf8')), []);
  await f.home.tell(id, 'tell once');
  await until(() => f.reports.ready.length === 2 && JSON.parse(readFileSync(contacts, 'utf8')).length === 0);
  assert.deepEqual(seenAtSend.tell, ['lab']);
  assert.deepEqual(JSON.parse(readFileSync(contacts, 'utf8')), []);
  await f.home.resumeByUser(id, 'hold user resume');
  await until(() => f.release.has('hold user resume'));
  assert.deepEqual(seenAtSend.resume, ['lab']);
  disconnect();
});

for (const cut of ['before', 'after', 'handoff', ...(soak ? ['grouped', 'held'] : [])]) test(`reliability: one report after a worker crash (${cut})`, async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'worker-'));
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'test/fixtures/crash-worker.ts', workspace, cut], { encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  if (process.platform === 'win32') assert.equal(result.status, 86, result.stderr);
  else assert.equal(result.signal, 'SIGKILL', result.stderr);
  const finished = readRuns(workspace).filter(run => run.state === 'completed');
  assert.equal(finished.length, cut === 'grouped' ? 2 : 1);
  // /complete lost its reply. The surviving RPC window queues the same ending for the next worker.
  if (cut === 'handoff') queueWindow(workspace, {
    id: 'window', pid: process.pid, task: 'window', cwd: workspace, model: 'fixture', thinking: 'off',
    reason: 'complete', text: 'finished task', undelivered: ['missed steer'],
  });
  const f = await setup(t, 4, false, workspace);
  f.bridge();
  await until(() => f.idle.length);
  const results = f.reports.ready.filter(r => r.text.includes('finished task'));
  assert.equal(results.length, 1);
  assert.equal(results[0].text.match(/finished task/g)?.length, finished.length);
  for (const run of finished) assert.ok(results[0].text.includes(`[${run.id}]`));
  if (cut === 'handoff') {
    assert.equal(results[0].text, finished[0].handoff?.text);
    assert.deepEqual(readRuns(workspace)[0].guidance.map(g => g.text), ['missed steer']);
  }
  if (cut !== 'held') assert.deepEqual(f.calls, [], 'the completed task must not run again');
});

test(`reliability: repeated lost events and ACKs (SEED=${traceSeed})`, async t => {
  const pick = random(), f = await setup(t), window = await f.window();
  const main: string[] = [], chat: string[] = [];
  for (let i = 0; i < (soak ? 60 : 3); i++) {
    const task = `hold result ${i}`, parent = pick(2) ? chat : main;
    const cuts = Array.from({ length: 1 + pick(4) }, () => pick(2) ? 'event' : 'ack');
    let dropped = false;
    const reconnect = () => f.bridge(frame => {
      if (frame.kind !== cuts[0]) return false;
      cuts.shift(); dropped = true; return true;
    });
    reconnect();
    let disconnect;
    if (parent === chat) await window.spawn([task]); else await f.start(task);
    await until(() => f.release.has(task));
    f.release.get(task)!();
    do {
      await until(() => dropped && !f.children.active);
      if (pick(2)) await f.restart();
      dropped = false; disconnect = reconnect();
    } while (cuts.length);
    await until(() => JSON.parse(readFileSync(join(f.workspace, 'outbox.json'), 'utf8')).ackedSeq === i + 1);
    disconnect();
    parent.push(task);
    const results = (messages: string[]) => messages.map(text => text.match(/finished (hold result \d+)/)?.[1]);
    assert.deepEqual(results(window.messages), chat);
    assert.deepEqual(results(new PendingReports(f.dir).ready.map(report => report.text)), main);
  }
  assert.equal(f.calls.length, main.length + chat.length);
});

test('unchanged Context is omitted on spawn/tell/resume and resent only when it changes', async t => {
  const f = await setup(t);
  const wireOps: { action: string; hasContext: boolean }[] = [];
  f.bridge(frame => {
    if (frame.kind === 'request') {
      wireOps.push({ action: frame.operation.action, hasContext: 'context' in frame.operation && frame.operation.context !== undefined });
    }
    return false;
  });

  // First spawn after hello has the same context as hello, so context is omitted.
  const id = await f.start('hold context');
  await until(() => f.release.has('hold context'));
  const contextFile = join(f.workspace, 'context.json');
  const firstIno = statSync(contextFile).ino;
  const firstSpawn = wireOps.find(o => o.action === 'spawn');
  assert.equal(firstSpawn?.hasContext, false);

  // Tell with unchanged context omits context and does not rewrite context.json.
  await f.home.tell(id, 'steer one');
  assert.equal(wireOps.at(-1)?.action, 'tell');
  assert.equal(wireOps.at(-1)?.hasContext, false);
  assert.equal(statSync(contextFile).ino, firstIno);

  // Append a message so Home's view changes: the next tell MUST ship the updated context and update context.json.
  f.memory.append('user', 'changed view');
  await f.memory.settle();
  await f.home.tell(id, 'steer two');
  assert.equal(wireOps.at(-1)?.action, 'tell');
  assert.equal(wireOps.at(-1)?.hasContext, true);
  assert.match(readFileSync(contextFile, 'utf8'), /changed view/);
  const updatedIno = statSync(contextFile).ino;

  // Once acked, the following tell with the same updated view omits context again.
  await f.home.tell(id, 'steer three');
  assert.equal(wireOps.at(-1)?.hasContext, false);
  assert.equal(statSync(contextFile).ino, updatedIno);

  // Finish and resume with unchanged context: resume omits context too.
  f.release.get('hold context')!();
  await until(() => !f.children.active && f.reports.ready.length > 0);
  await f.home.resumeByUser(id, 'follow up');
  await until(() => !f.children.active);
  assert.equal(wireOps.at(-1)?.action, 'resume');
  assert.equal(wireOps.at(-1)?.hasContext, false);
});

test('reconnect delivers active and changed runs first and skips unchanged historical finished runs', async t => {
  const f = await setup(t);
  const disconnect = f.bridge();
  // Seed 40 historical finished runs on the worker and sync them to Home.
  for (let i = 0; i < 40; i++) {
    const id = `hist${String(i).padStart(4, '0')}`;
    f.children.history.save({ id, task: `old ${i}`, cwd: f.workspace, model: 'fixture', thinking: 'off',
      state: 'completed', started: 100 + i, ended: 200 + i, depth: 1, guidance: [], parentSession: 'main', report: `done ${i}` });
  }
  const activeId = await f.start('hold active');
  await until(() => f.release.has('hold active') && f.home.history.records.has('hist0039'));
  disconnect();

  // Modify one historical run while offline so it differs from Home's copy.
  const modifiedId = 'hist0005';
  const prev = f.children.history.records.get(modifiedId)!;
  f.children.history.save({ ...prev, report: 'updated offline' });

  // Reconnect and record every `run` frame sent before `ready`.
  const beforeReady: string[] = [];
  let sawReady = false;
  f.bridge(frame => {
    if (frame.kind === 'run' && !sawReady) beforeReady.push(frame.run.id);
    if (frame.kind === 'ready') sawReady = true;
    return false;
  });
  await until(() => sawReady);

  // Only the active run and the modified run should be sent — the 39 unchanged historical runs are skipped,
  // and the active run arrives before the modified finished run.
  assert.deepEqual(beforeReady, [activeId, modifiedId]);
  assert.equal(f.home.history.records.get(modifiedId)?.report, 'updated offline');

  // Even without `known` (raw/older client), active runs still precede historical finished runs.
  const raw = createConnection(profileSocket(f.workspace, 'remote'));
  const rawOrder: string[] = [];
  const rawReady = Promise.withResolvers<void>();
  receive<ToHome>(raw, frame => {
    if (frame.kind === 'run') rawOrder.push(frame.run.id);
    if (frame.kind === 'ready') rawReady.resolve();
  }, rawReady.reject);
  send(raw, { kind: 'hello', version: REMOTE_PROTOCOL });
  try {
    await rawReady.promise;
    assert.equal(rawOrder[0], activeId);
    assert.equal(rawOrder.length, 41);
  } finally { raw.destroy(); }

  f.release.get('hold active')!();
  await until(() => !f.children.active);
});

test('live saves and deletes during snapshot backpressure are never overwritten or resurrected', async t => {
  const f = await setup(t);
  // Seed many large finished runs so the reconnect snapshot overflows the socket send buffer and awaits drain().
  const bigReport = 'x'.repeat(250_000);
  for (let i = 0; i < 12; i++) {
    const id = `snap${String(i).padStart(4, '0')}`;
    f.children.history.save({ id, task: `task ${i}`, cwd: f.workspace, model: 'fixture', thinking: 'off',
      state: 'completed', started: 100 + i, ended: 200 + i, depth: 1, guidance: [], parentSession: 'main', report: bigReport });
  }
  const mutatedId = 'snap0010', deletedId = 'snap0011';

  // Open a raw bridge where we pause reading on the Home side as soon as `hello` is forwarded,
  // forcing the worker snapshot loop into `drain()`, then mutate + delete queued runs before resuming.
  const worker = createConnection(profileSocket(f.workspace, 'remote'));
  const home = createConnection(profileSocket(f.dir, 'remote'));
  t.after(() => { worker.destroy(); home.destroy(); });
  let paused = false, sawReady = false;
  receive<ToWorker>(home, frame => {
    send(worker, frame);
    if (frame.kind === 'hello' && !paused) {
      paused = true;
      worker.pause();
    }
  }, assert.fail);
  receive<ToHome>(worker, frame => {
    send(home, frame);
    if (frame.kind === 'ready') sawReady = true;
  }, assert.fail);
  send(home, { kind: 'link', machine: 'lab', cwd: f.workspace });

  await until(() => paused);
  // Give the worker loop time to start streaming the snapshot and block on drain().
  await delay(80);
  const current = f.children.history.records.get(mutatedId)!;
  f.children.history.save({ ...current, report: 'live update during drain' });
  f.children.history.remove(deletedId);

  worker.resume();
  await until(() => sawReady);
  assert.equal(f.home.history.records.get(mutatedId)?.report, 'live update during drain');
  assert.equal(f.home.history.records.has(deletedId), false);
});

test('context omission handles failed ops, concurrent requests, omitted spawn frozen view, and legacy workers', async t => {
  // 1. Handshake A -> failed tell B -> tell/spawn A must NOT omit A; omitted spawn must still receive frozen view A.
  const f = await setup(t);
  const sentOps: { action: string; hasContext: boolean; view?: string }[] = [];
  f.bridge(frame => {
    if (frame.kind === 'request') {
      const ctx = 'context' in frame.operation ? frame.operation.context : undefined;
      sentOps.push({ action: frame.operation.action, hasContext: ctx !== undefined, view: ctx?.view });
    }
    return false;
  });

  // Handshake with view A, then spawn with omitted context and verify the child STILL gets frozen view A (not memory.launch()).
  f.memory.append('user', 'frozen-view-A');
  await f.memory.settle();
  const id = await f.start('hold frozen');
  await until(() => f.release.has('hold frozen'));
  assert.equal(sentOps.at(-1)?.action, 'spawn');
  assert.equal(sentOps.at(-1)?.hasContext, false);
  const spawnedUserText = JSON.stringify(f.calls.at(-1)?.messages ?? []);
  assert.match(spawnedUserText, /frozen-view-A/, 'omitted spawn still uses worker seeded frozen context view');

  // Now simulate Home sending a failing tell with context B that ACTUALLY reaches the worker
  // (worker calls seed(B) before rejecting because `deadbeef` does not exist on the worker),
  // followed by an op with context A: Home MUST see worker acked B and resend full context A.
  f.home.history.save({ id: 'deadbeef', task: 'ghost', cwd: f.workspace, model: 'fixture', thinking: 'off',
    state: 'running', started: 1, depth: 1, guidance: [], parentSession: 'main', machine: 'lab' });
  const ctxA = await f.home.remoteContext();
  const ctxB = { ...ctxA, view: `${ctxA.view}\n<!-- B -->` };
  let override: typeof ctxA | undefined = ctxB;
  const origRemoteContext = f.home.remoteContext.bind(f.home);
  f.home.remoteContext = async () => override ?? origRemoteContext();

  await assert.rejects(f.home.tell('deadbeef', 'fail with B'), /No running subagent deadbeef/);
  assert.equal(sentOps.at(-1)?.action, 'tell');
  assert.equal(sentOps.at(-1)?.hasContext, true);
  assert.match(readFileSync(join(f.workspace, 'context.json'), 'utf8'), /<!-- B -->/);

  // Next op uses context A: worker has B (reported in error reply contextHash), so Home MUST resend full A!
  override = ctxA;
  await f.home.tell(id, 'recover A');
  assert.equal(sentOps.at(-1)?.action, 'tell');
  assert.equal(sentOps.at(-1)?.hasContext, true);
  assert.doesNotMatch(readFileSync(join(f.workspace, 'context.json'), 'utf8'), /<!-- B -->/);

  // 2. Concurrent requests: from settled A, fire tell(B) and tell(A) concurrently before tell(B) replies.
  //    tell(A) must NOT omit A against the stale A ACK while tell(B) is mutating worker context!
  sentOps.length = 0;
  let callCount = 0;
  f.home.remoteContext = async () => (++callCount === 1 ? ctxB : ctxA);
  const [r1, r2] = await Promise.all([f.home.tell(id, 'concurrent B'), f.home.tell(id, 'concurrent A')]);
  assert.match(r1, /queued|sent/i); assert.match(r2, /queued|sent/i);
  assert.equal(sentOps.length, 2);
  assert.equal(sentOps[0].hasContext, true);
  assert.equal(sentOps[1].hasContext, true, 'concurrent tell(A) must not omit while mutating tell(B) is in flight');
  assert.doesNotMatch(readFileSync(join(f.workspace, 'context.json'), 'utf8'), /<!-- B -->/);

  f.home.remoteContext = origRemoteContext;
  f.release.get('hold frozen')!();
  await until(() => !f.children.active);

  // 3. Legacy worker (ready & replies omit contextHash): Home MUST always send full context on spawn and tell.
  const legacySeen: { action: string; hasContext: boolean }[] = [];
  const legacySock = createConnection(profileSocket(f.dir, 'remote'));
  t.after(() => legacySock.destroy());
  let legacyReady = false;
  receive<ToWorker>(legacySock, frame => {
    if (frame.kind === 'hello') {
      // Legacy ready omits contextHash.
      send(legacySock, { kind: 'ready', ids: [], idle: true });
      legacyReady = true;
    } else if (frame.kind === 'request') {
      legacySeen.push({ action: frame.operation.action, hasContext: 'context' in frame.operation && frame.operation.context !== undefined });
      // Legacy reply omits contextHash.
      send(legacySock, { kind: 'reply', opId: frame.opId, text: 'ok' });
    }
  }, assert.fail);
  send(legacySock, { kind: 'link', machine: 'oldbox', cwd: f.workspace });
  await until(() => legacyReady);
  await f.home.start([{ task: 'one' }], f.workspace, undefined, undefined, undefined, 'oldbox');
  await f.home.start([{ task: 'two' }], f.workspace, undefined, undefined, undefined, 'oldbox');
  assert.deepEqual(legacySeen, [{ action: 'spawn', hasContext: true }, { action: 'spawn', hasContext: true }]);
});

test('hello bounds optional known catalog by UTF-8 byte length and falls back to full snapshot', async t => {
  const f = await setup(t);
  // Seed finished runs on both worker and Home, and override Home's context view with multi-byte UTF-8 emojis
  // whose UTF-8 byte length (4 bytes/emoji) pushes `hello` over MAX_HELLO_BYTES (while UTF-16 `.length` is half as large).
  for (let i = 0; i < 20; i++) {
    const id = `know${String(i).padStart(4, '0')}`;
    const run = { id, task: `done ${i}`, cwd: f.workspace, model: 'fixture', thinking: 'off' as const,
      state: 'completed' as const, started: 100 + i, ended: 200 + i, depth: 1, guidance: [], parentSession: 'main', report: 'ok' };
    f.children.history.save(run);
    f.home.history.save({ ...run, machine: 'lab' });
  }
  const orig = f.home.remoteContext.bind(f.home);
  const emojiView = '🌍'.repeat(983_600); // UTF-16 length = 1,967,200, UTF-8 bytes = 3,934,400 (> MAX_FRAME - 65_536 - known)
  f.home.remoteContext = async () => ({ ...(await orig()), view: emojiView });

  let helloBytes = 0, hadKnown: boolean | undefined, sawReady = false, runsBeforeReady = 0;
  f.bridge(frame => {
    if (frame.kind === 'hello') {
      helloBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8');
      hadKnown = frame.known !== undefined;
    }
    if (frame.kind === 'run' && !sawReady) runsBeforeReady++;
    if (frame.kind === 'ready') sawReady = true;
    return false;
  });
  await until(() => sawReady);
  assert.ok(helloBytes > 3_930_000 && helloBytes <= MAX_FRAME, `hello frame (${helloBytes} bytes) fits within MAX_FRAME`);
  assert.equal(hadKnown, false, 'oversized known catalog is omitted so hello stays under MAX_FRAME');
  assert.equal(runsBeforeReady, 20, 'worker falls back cleanly to full snapshot when known is omitted');
});

test('Main hands worker subtrees and a held result to a Home window, including tell rights and a fresh ordered group', async t => {
  const f = await setup(t, 6, true); f.bridge();
  const { messages } = await f.window();
  const reply = await f.home.start([{ task: 'hold first' }, { task: 'done' }, { task: 'hold second' }], f.dir, undefined, undefined, undefined, 'lab');
  const [a, done, b] = reply.slice(9).split('.')[0].split(', ');
  const [nested] = await f.children.spawn([{ task: 'hold nested' }], f.workspace, undefined, a);
  await until(() => f.home.history.records.has(nested) && f.home.history.records.get(done)?.state === 'completed' && f.release.size === 3);
  const [local] = await f.home.spawn([{ task: 'hold local' }], f.dir);
  await assert.rejects(f.home.handover('window01', 'mixed', [a, local]), /one machine/);
  await f.home.handover('window01', 'Take these.', [b, a, done]);
  assert.match(messages[0], new RegExp(`Take these.*You now manage ${b}.*You now manage ${a}.*${done}.*Already finished.*Reply:`, 's'));
  for (const id of [a, b, done]) {
    const run = f.children.history.records.get(id)!;
    assert.equal(run.homeWindow, 'window01'); assert.equal(run.parentId, undefined);
    assert.equal(f.home.history.records.get(id)?.parentId, 'window01');
  }
  await assert.rejects(f.home.handover('window01', 'again', [nested]), /own descendants/);
  assert.equal(f.children.live(nested)?.info.parentId, a);
  await f.children.live(b)!.session.agent.state.tools.find(t => t.name === 'tell_parent')!.execute('news', { message: 'Good news.' });
  await until(() => messages.some(text => text.includes('Good news.')));
  assert.match(await f.home.guide('window01', done, 'another check'), /resumed/);
  await until(() => messages.some(text => text.startsWith(`[${done}]`)));
  f.release.get('hold first')!(); f.release.get('hold nested')!();
  await until(() => !f.children.live(a));
  assert.ok(!messages.some(text => text.startsWith(`[${a}]`)));
  f.release.get('hold second')!();
  await until(() => messages.some(text => text.startsWith(`[${b}] finished`)));
  assert.match(messages.at(-1)!, new RegExp(`^\\[${b}\\].*\\[${a}\\]`, 's'));
  assert.equal(f.reports.length, 0);
});

test('a worker window can take a previously inherited agent, steer it locally, and return it on completion', async t => {
  const f = await setup(t); f.bridge();
  const first = await f.window();
  const [child] = await first.spawn(['hold survivor']);
  f.home.markCompleting('window01');
  await until(() => f.children.live(child)?.info.inheritedFrom === 'window01');
  const inbox: string[] = [], window = await connectWindow(f.workspace, event => inbox.push(event.text), () => {});
  t.after(() => window.close());
  await window.request('register', JSON.stringify({ id: 'other', pid: process.pid, task: 'chat', cwd: f.workspace, model: 'fixture', thinking: 'off', receives: true }));
  await until(() => f.home.history.records.has('other'));
  await f.home.handover('other', 'Continue here.', [child]);
  await until(() => inbox.some(text => text.includes(`You now manage ${child}`)));
  assert.equal(f.home.history.records.get(child)?.inheritedFrom, undefined);
  assert.equal(f.home.history.records.get(child)?.parentId, 'other');
  assert.equal(f.children.live(child)?.info.parentId, 'other');
  assert.match((await window.request('tell', JSON.stringify({ id: child, message: 'carry on' })))!, /queued/);
  await window.request('completing');
  await until(() => f.home.history.records.get(child)?.inheritedFrom === 'other');
  assert.equal(f.home.history.records.get(child)?.parentId, undefined);
  await window.request('handoff', 'Done.');
});

test('a failed Home handover delivers the detached group result to Main exactly once', async t => {
  const f = await setup(t, 4, true); f.bridge();
  await f.window();
  t.after(f.home.connectWindow('window01', () => false));
  const reply = await f.home.start([{ task: 'hold A' }, { task: 'hold B' }], f.dir, undefined, undefined, undefined, 'lab');
  const [a, b] = reply.slice(9).split('.')[0].split(', ');
  await until(() => f.release.size === 2);
  f.release.get('hold A')!();
  await until(() => f.home.history.records.get(a)?.state === 'completed');
  assert.equal(f.reports.length, 0);
  await assert.rejects(f.home.handover('window01', 'take A', [a]), /returned to Main/);
  f.release.get('hold B')!();
  await until(() => f.reports.ready.some(r => r.text.includes('finished hold B')));
  assert.deepEqual(f.reports.ready.map(r => r.text.split('\n')[0]), [`[${a}] finished hold A`, `[${b}] finished hold B`]);
  assert.equal(f.home.history.records.get(a)?.inheritedFrom, undefined);
});

test('a failed Home handover does not repeat an already delivered result', async t => {
  const f = await setup(t); f.bridge();
  await f.window();
  t.after(f.home.connectWindow('window01', () => false));
  const done = await f.start('done');
  await until(() => f.reports.length === 1);
  await assert.rejects(f.home.handover('window01', 'take it', [done]), /returned to Main/);
  await until(() => !f.home.history.records.get(done)?.pendingRelease);
  assert.equal(f.reports.length, 1);
});

test('a failed handover restores the held answer, not a later answer already delivered by the same run', async t => {
  const f = await setup(t, 4, true); f.bridge();
  await f.window();
  t.after(f.home.connectWindow('window01', () => false));
  const reply = await f.home.start([{ task: 'hold original' }, { task: 'hold sibling' }], f.dir, undefined, undefined, undefined, 'lab');
  const id = reply.slice(9, 17);
  await until(() => f.release.size === 2);
  f.release.get('hold original')!();
  await until(() => f.home.history.records.get(id)?.state === 'completed');
  await f.home.tell(id, 'Now do something else');
  await until(() => f.reports.length === 1);
  await assert.rejects(f.home.handover('window01', 'take it', [id]), /returned to Main/);
  assert.match(f.reports.ready[1].text, /finished hold original/);
});

test('closing during a worker handover returns live work without attributing it to the window', async t => {
  const f = await setup(t);
  f.bridge(frame => {
    if (frame.kind === 'run' && frame.run.homeWindow === 'window01') f.home.markCompleting('window01');
    return false;
  });
  await f.window();
  const child = await f.start('hold close');
  await until(() => f.release.has('hold close'));
  await assert.rejects(f.home.handover('window01', 'take it', [child]), /returned to Main/);
  await until(() => !f.children.live(child)?.info.homeWindow);
  f.release.get('hold close')!();
  await until(() => f.reports.length === 1);
  assert.match(f.reports.ready[0].text, /finished hold close/);
  assert.doesNotMatch(f.reports.ready[0].text, /window01/);
  assert.equal(f.home.history.records.get(child)?.inheritedFrom, undefined);
});

test('a failed Home notification releases remote work, which can then move to a different window', async t => {
  const f = await setup(t); f.bridge();
  const root = await f.start('hold root');
  const [nested] = await f.children.spawn([{ task: 'hold nested' }], f.workspace, undefined, root);
  await until(() => f.home.history.records.has(nested));
  await f.home.adopt({ id: 'old', pid: process.pid, task: 'chat', cwd: f.dir, model: 'fixture', thinking: 'off' }, { announce: false });
  t.after(f.home.connectWindow('old', () => false));
  await assert.rejects(f.home.handover('old', 'here', [nested]), /returned to Main/);
  await until(() => !f.home.history.records.get(nested)?.pendingRelease);
  assert.equal(f.children.live(nested)?.info.inheritedFrom, undefined);
  const { messages } = await f.window();
  await f.home.handover('window01', 'here', [nested]);
  assert.equal(f.children.live(nested)?.info.homeWindow, 'window01');
  assert.equal(f.children.live(nested)?.info.depth, 1);
  assert.equal(f.home.history.records.get(nested)?.inheritedFrom, undefined);
  assert.match(messages[0], /You now manage/);
  f.home.markCompleting('window01');
  await until(() => f.children.live(nested)?.info.inheritedFrom === 'window01');
  assert.equal(f.home.history.records.get(nested)?.parentId, undefined);
});

test('splitting a worker group at its first member keeps both partial groups addressed to their own parent', async t => {
  const f = await setup(t, 4, true); f.bridge();
  const { messages } = await f.window();
  const reply = await f.home.start(['a', 'b', 'c', 'd'].map(name => ({ task: `hold ${name}` })), f.dir, undefined, undefined, undefined, 'lab');
  const [a, b, c, d] = reply.slice(9).split('.')[0].split(', ');
  await until(() => f.release.size === 4);
  await f.home.handover('window01', 'take two', [a, b]);
  for (const [name, id] of [['c', c], ['a', a], ['d', d], ['b', b]]) {
    f.release.get(`hold ${name}`)!();
    await until(() => !f.children.live(id));
  }
  await until(() => messages.length + f.reports.length === 3);
  assert.match(f.reports.ready[0].text, new RegExp(`^\\[${c}\\].*\\[${d}\\]`, 's'));
  assert.match(messages[1], new RegExp(`^\\[${a}\\].*\\[${b}\\]`, 's'));
});

test('a rejected handover can retry to the same Home window, including after a lost rollback and a refused retry', async t => {
  const f = await setup(t);
  let dropped = false;
  f.bridge(frame => dropped = frame.kind === 'release');
  const child = await f.start('hold retry');
  await until(() => f.release.has('hold retry'));
  f.connects.length = 0;
  const { messages } = await f.window();
  const reject = f.home.connectWindow('window01', () => false);
  await assert.rejects(f.home.handover('window01', 'first', [child]), /returned to Main/);
  reject();
  await until(() => dropped && f.connects.length);
  assert.equal(f.children.live(child)?.info.homeWindow, 'window01');
  t.after(f.home.connectWindow('window01', text => { messages.push(text); return true; }));
  // The reconnect snapshot still names the window. Even if the next adoption fails, Main must keep the child.
  const retry = f.home.handover('window01', 'invalid', [child, child]);
  f.bridge();
  await assert.rejects(retry, /Duplicate/);
  assert.equal(f.children.live(child)?.info.homeWindow, undefined);
  assert.equal(f.home.history.records.get(child)?.parentId, undefined);
  assert.equal(f.home.history.records.get(child)?.inheritedFrom, undefined);
  assert.equal(messages.length, 0);
  await f.home.handover('window01', 'again', [child]);
  assert.equal(f.home.history.records.get(child)?.parentId, 'window01');
  assert.match(messages[0], /again.*You now manage/s);
  await f.home.guide('window01', child, 'finish');
  assert.equal(f.children.live(child)?.info.homeWindow, 'window01');
  f.release.get('hold retry')!();
  await until(() => messages.some(text => text.startsWith(`[${child}]`)));
  assert.equal(f.reports.length, 0);
});

test('a terminal window reads its queued handover even if its current turn aborts without local children', async t => {
  const f = await setup(t); f.bridge();
  const [window] = await f.home.spawn([{ task: 'hold window' }], f.dir, undefined, undefined, true);
  const child = await f.start('hold remote');
  await until(() => f.release.has('hold window'));
  await f.home.handover(window, 'coordinate', [child]);
  await f.home.live(window)!.session.abort();
  await until(() => f.calls.some(call => call.last.includes(`You now manage ${child}`)));
  assert.equal(f.home.history.records.get(child)?.parentId, window);
});
