import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { runPage, searchTool } from '../src/core/tools.ts';
import { applyMemoryDelta, memoryDelta, memoryDirectory, memoryManifest, placement, readMemory, readRun, readRuns, type RunInfo } from '../src/files.ts';
import { Memory } from '../src/memory.ts';
import { MemoryReplica } from '../src/memory-replica.ts';
import { RunHistory } from '../src/runs.ts';
import { atomicWrite } from '../src/store.ts';
import { memoryTools } from '../src/tools.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'remote-core-'));
const seed = '<chat>\n0+1|user: frozen\n</chat>';
const sync = (home: string, replica: string) => applyMemoryDelta(replica, memoryDelta(home, memoryManifest(replica)));
async function writeMemory(dir: string, ...texts: string[]) {
  const memory = new Memory(dir, async () => 'summary');
  for (const text of texts) memory.append('user', text);
  await memory.settle(undefined, 'tree');
  await memory.close();
}

test('Home lists machine projections, but never recovers, resumes, adopts or removes them as local work', async () => {
  const dir = temp(), history = new RunHistory(dir), replica = temp(), events: string[] = [];
  const run: RunInfo = { id: 'abc12345', machine: 'lab', task: 'work', cwd: dir, model: 'test', thinking: 'off', parentSession: 's', depth: 1, started: 1, state: 'running', guidance: [] };
  history.save(run);
  history.save({ ...run, id: 'cut', state: 'interrupted', cutOff: true });
  history.save({ ...run, id: 'ending', connected: true, state: 'completed', handoff: { reason: 'complete', text: 'done' } });
  assert.deepEqual(readdirSync(join(dir, 'runs')), ['remote']);
  assert.equal(placement(readRun(dir, run.id)), 'machine');
  const before = readRuns(dir);
  assert.equal(before.length, 3);
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  const children = new Children(new MemoryReplica(replica, seed, (_, text) => events.push(text)), new ModelRegistry(runtime),
    () => ({ provider: 'test', model: 'test', thinking: 'off' }), () => '', async text => { events.push(text); }, text => events.push(text), dir);
  assert.deepEqual(children.history.records.get(run.id), run);
  await children.recoverHandoffs(); await children.resumeCutOff();
  await assert.rejects(children.tell(run.id, 'hi'), /runs on lab/);
  await assert.rejects(children.resumeByUser('cut', 'hi'), /runs on lab/);
  await assert.rejects(children.start([{ task: 'manage' }], dir, undefined, undefined, [run.id]), /runs on lab/);
  await assert.rejects(children.remove('ending'), /runs on lab/);
  await children.close();
  assert.deepEqual(readRuns(dir), before);
  assert.deepEqual(events, []);
  history.save({ ...run, machine: undefined, state: 'completed' });
  assert.deepEqual(readRuns(dir).filter(r => r.id === run.id).map(placement), ['here', 'machine']);
});

test('a frozen view and remote transcript pages work immediately; memory tools wait for the initial copy', async () => {
  const home = temp(), replica = temp(), source = new MemoryReplica(replica, seed, () => {});
  const controller = new AbortController();
  const [zoom, date] = memoryTools(signal => source.read(signal), async (id, { offset, limit }, signal) => {
    assert.equal(signal, controller.signal);
    return id === '12345678' ? { page: runPage('first second third', offset, limit) } : undefined;
  });
  assert.equal(await source.launch(), seed);
  assert.deepEqual((await zoom.execute('', { id: '12345678', offset: 6, limit: 6 }, controller.signal)).content,
    [{ type: 'text', text: 'second\n[characters 6-12 of 18; go on with offset 12]' }]);
  const waiting = date.execute('', { id: 0 }, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  const opened = zoom.execute('', { id: 0 });
  const found = searchTool(signal => source.read(signal)).execute('', { text: 'world' });
  await writeMemory(home, 'hello', 'world');
  sync(home, replica);
  assert.deepEqual((await opened).content, [{ type: 'text', text: '0+1|user: hello' }]);
  assert.match((await found).content[0].text, /1 message contains "world"/);
  assert.match(await source.launch(), /1\+1\|user: world/);
  const newer = '<chat>\n0+4|later\n</chat>';
  assert.equal(await source.view(newer), newer, 'a persisted hourly view is ahead of this replica');
});

test('a new launch waits for the delta covering its frozen view, but keeps older history available offline', async () => {
  const home = temp(), replica = temp();
  await writeMemory(home, 'first', 'second'); sync(home, replica);
  await writeMemory(home, 'third');
  const newer = (await readMemory(home)).render();
  const source = new MemoryReplica(replica, newer, () => {});
  assert.equal(await source.launch(), newer);
  const [zoom] = memoryTools(signal => source.read(signal));
  const opened = zoom.execute('', { id: 2 });
  const older = new MemoryReplica(replica, newer, () => {}, 0);
  assert.equal((await older.read()).text(1), 'second', 'timeout still allows reading the previous sync');
  sync(home, replica);
  assert.deepEqual((await opened).content, [{ type: 'text', text: '2+1|user: third' }]);
});

test('a rotated log can end with either a torn line or a complete record missing its newline', async () => {
  const line = (i: number) => JSON.stringify({ i, date: '2026-12-14T00:00:00.000Z', kind: 'user', text: `message ${i}` });
  for (const torn of [true, false]) {
    const home = temp(), replica = temp(), yesterday = 'main/2026-12-14.jsonl';
    const prefix = torn ? line(0) + '\n' : line(0);
    atomicWrite(join(home, yesterday), prefix + (torn ? '{"i":1,' : ''));
    atomicWrite(join(home, 'main/2026-12-15.jsonl'), line(1) + '\n');
    sync(home, replica);
    assert.equal(readFileSync(join(replica, yesterday), 'utf8'), prefix);
    assert.equal((await readMemory(replica)).text(1), 'message 1');
    assert.deepEqual(memoryDelta(home, memoryManifest(replica)).files, []);
  }
});

test('memory tool waits end at the deadline or immediately on a failed first sync', async () => {
  const replica = temp();
  await assert.rejects(new MemoryReplica(replica, seed, () => {}, 5).read(), /did not finish in time.*<chat>.*retry later/);
  for (const state of ['offline', 'failed']) {
    atomicWrite(join(replica, 'sync.json'), JSON.stringify({ state }));
    await assert.rejects(new MemoryReplica(replica, seed, () => {}).read(AbortSignal.timeout(1000)), new RegExp(`${state}.*<chat>`));
  }
});

test('incremental copies send dependencies before readers, skip private files and retain a good snapshot during a torn update', async () => {
  const home = temp(), replica = temp(), source = new MemoryReplica(replica, seed, () => {});
  await writeMemory(home, 'first message');
  for (const name of ['runs/a.optchat.json', 'usage.jsonl', 'pending-reports.json', 'inbox', 'remote-windows/a.json']) atomicWrite(join(home, name), 'private');
  atomicWrite(join(home, 'AGENTS.md'), 'work'); atomicWrite(join(home, 'config.json'), '{}');
  atomicWrite(join(home, 'images', '0123456789abcdef.png'), Buffer.of(1, 2, 3));
  const initial = memoryDelta(home, memoryManifest(replica));
  assert.deepEqual(initial.files.map(f => f.name.split('/')[0]), ['images', 'main', 'tree', 'view.json', 'AGENTS.md', 'config.json']);
  applyMemoryDelta(replica, initial);
  assert.deepEqual(memoryDelta(home, memoryManifest(replica)).files, []);
  const first = await source.read();
  assert.equal(await source.read(), first);
  const gap = join(replica, 'main', 'gap.jsonl');
  appendFileSync(gap, JSON.stringify({ ...first.entries()[0], i: 2 }) + '\n');
  assert.equal(await source.read(), first, 'an invalid log is not cached');
  rmSync(gap);
  await writeMemory(home, 'second');
  atomicWrite(join(home, 'AGENTS.md'), 'play');
  const update = memoryDelta(home, memoryManifest(replica));
  const tail = update.files.find(f => f.name.startsWith('main/'))!;
  assert.ok(tail.offset > 0);
  assert.doesNotMatch(Buffer.from(tail.data).toString(), /first message/);
  applyMemoryDelta(replica, update);
  assert.equal((await source.read()).text(1), 'second');
  assert.equal(readFileSync(join(replica, 'AGENTS.md'), 'utf8'), 'play');
  const log = join(home, tail.name);
  writeFileSync(log, readFileSync(log, 'utf8').replace('first message', 'one'));
  sync(home, replica);
  assert.equal((await source.read()).text(0), 'one');
});

test('an import becomes visible only when its generation is fully installed', async () => {
  const home = temp(), replica = temp(), next = `memories/${randomUUID()}`;
  await writeMemory(home, 'old'); sync(home, replica);
  await writeMemory(join(home, next), 'new');
  atomicWrite(join(home, 'active-memory.json'), JSON.stringify(next));
  const delta = memoryDelta(home, memoryManifest(replica));
  assert.throws(() => applyMemoryDelta(replica, { ...delta, files: [...delta.files, { name: '../usage.jsonl', offset: 0, data: Buffer.of(0) }] }));
  assert.equal((await readMemory(memoryDirectory(replica))).text(0), 'old');
  assert.equal(existsSync(join(replica, 'usage.jsonl')), false);
  sync(home, replica);
  assert.equal((await readMemory(memoryDirectory(replica))).text(0), 'new');
});
