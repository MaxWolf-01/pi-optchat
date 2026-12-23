import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { random, seed as traceSeed, soak } from './fixtures/reliability.ts';
import { Children } from '../src/agents.ts';
import { runPage, searchTool } from '../src/core/tools.ts';
import { applyMemoryDelta, commitMemoryPlan, markMemorySync, memoryDelta, memoryDirectory, memoryGeneration, memoryManifest,
  memoryPlan, placement, readMemory, readMemoryChunk, readRun, readRuns, stageMemoryChunk, type RunInfo } from '../src/files.ts';
import { Memory, MemoryReader } from '../src/memory.ts';
import { MemoryReplica } from '../src/memory-replica.ts';
import { appendDelta } from '../src/replica-sync.ts';
import { RunHistory } from '../src/runs.ts';
import { atomicWrite, logTailCount } from '../src/store.ts';
import { memoryTools } from '../src/tools.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'remote-core-'));
const seed = { view: '<chat>\n0+1|user: frozen\n</chat>' };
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
  await assert.rejects(children.interrupt(run.id), /runs on lab/);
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
  assert.equal(await source.launch(), seed.view);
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
  const source = new MemoryReplica(replica, { view: newer, generation: '.' }, () => {});
  assert.equal(await source.launch(), newer);
  const [zoom] = memoryTools(signal => source.read(signal));
  const opened = zoom.execute('', { id: 2 });
  const older = new MemoryReplica(replica, { view: newer, generation: '.' }, () => {}, 0);
  assert.equal((await older.read()).text(1), 'second', 'timeout still allows reading the previous sync');
  sync(home, replica);
  assert.deepEqual((await opened).content, [{ type: 'text', text: '2+1|user: third' }]);
});

test('a rebuilt view never uses the previous generation, even from a warm cache or a timed-out read', async () => {
  const home = temp(), replica = temp(), next = `memories/${randomUUID()}`;
  await writeMemory(home, 'old zero', 'old one'); sync(home, replica);
  const source = new MemoryReplica(replica, { ...seed, generation: '.' }, () => {}, 0);
  const old = await source.read();
  assert.equal(old.text(1), 'old one');
  await writeMemory(join(home, next), 'new zero');
  atomicWrite(join(home, 'active-memory.json'), JSON.stringify(next));
  const view = (await readMemory(memoryDirectory(home))).render();
  source.seed = { view, generation: next };
  assert.equal(await source.view(old.render()), view);
  await assert.rejects(source.read(), /Memory sync is out of date/);
  // The previous copy still says complete when a new request beats the app's background sync.
  const waiting = new MemoryReplica(replica, source.seed, () => {}).read(AbortSignal.timeout(5000));
  sync(home, replica);
  assert.equal((await waiting).text(0), 'new zero');
  assert.equal((await source.read()).text(0), 'new zero');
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
  const home = temp(), replica = temp(), file = join(home, 'main/large.jsonl');
  const large = JSON.stringify({ text: 'quoted \" }'.repeat(60_000) + '}' });
  atomicWrite(file, large.slice(0, -2)); // Ends on a brace inside a string, not the end of the object.
  assert.deepEqual(memoryPlan(home, memoryManifest(replica)).files, []);
  appendFileSync(file, large.slice(-2));
  assert.equal(memoryPlan(home, memoryManifest(replica)).files[0].size, large.length);
});

test('memory tool waits end at the deadline or immediately on a failed first sync, and resume waiting on syncing', async () => {
  const home = temp(), replica = temp();
  await assert.rejects(new MemoryReplica(replica, seed, () => {}, 5).read(), /did not finish in time.*<chat>.*retry later/);
  for (const state of ['offline', 'failed'] as const) {
    markMemorySync(replica, state);
    await assert.rejects(new MemoryReplica(replica, seed, () => {}).read(AbortSignal.timeout(1000)), new RegExp(`${state}.*<chat>`));
  }
  markMemorySync(replica, 'syncing');
  const source = new MemoryReplica(replica, seed, () => {});
  const waiting = source.read(AbortSignal.timeout(5000));
  await writeMemory(home, 'retried');
  sync(home, replica);
  assert.equal((await waiting).text(0), 'retried');
});

test('live sync status stays separate from the committed generation across offline, failed, syncing and legacy markers', async () => {
  const home = temp(), replica = temp(), next = `memories/${randomUUID()}`;
  await writeMemory(home, 'first', 'second'); sync(home, replica);
  await writeMemory(home, 'third');
  const newer = (await readMemory(home)).render();

  // Preserve committed generation even when transitioning from a legacy marker without `committed`.
  atomicWrite(join(replica, 'sync.json'), JSON.stringify({ state: 'complete' }));
  markMemorySync(replica, 'offline');
  assert.deepEqual(JSON.parse(readFileSync(join(replica, 'sync.json'), 'utf8')), { state: 'offline', committed: '.' });
  const sameGen = new MemoryReplica(replica, { view: newer, generation: '.' }, () => {});
  assert.equal((await sameGen.read(AbortSignal.timeout(1000))).text(1), 'second', 'offline fallback returns immediately without burning 30s');

  // Marking syncing resumes waiting for the newer delta on the same generation.
  markMemorySync(replica, 'syncing');
  const waited = sameGen.read(AbortSignal.timeout(5000));
  sync(home, replica);
  assert.equal((await waited).text(2), 'third');

  // After a rebuild, offline/failed fail fast instead of burning 30s, while syncing waits for the new generation.
  await writeMemory(join(home, next), 'rebuilt zero');
  atomicWrite(join(home, 'active-memory.json'), JSON.stringify(next));
  const rebuiltView = (await readMemory(memoryDirectory(home))).render();
  const rebuilt = new MemoryReplica(replica, { view: rebuiltView, generation: next }, () => {});
  for (const state of ['offline', 'failed'] as const) {
    markMemorySync(replica, state);
    assert.equal(JSON.parse(readFileSync(join(replica, 'sync.json'), 'utf8')).committed, '.');
    await assert.rejects(rebuilt.read(AbortSignal.timeout(1000)), new RegExp(`${state}.*<chat>`));
  }
  markMemorySync(replica, 'syncing');
  const pendingRebuild = rebuilt.read(AbortSignal.timeout(5000));
  sync(home, replica);
  assert.equal((await pendingRebuild).text(0), 'rebuilt zero');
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

test('an interrupted first copy, append and import resume mid-record without exposing a partial log', async () => {
  const home = temp(), replica = temp(), name = 'main/2026-12-14.jsonl';
  const plan = () => memoryPlan(home, memoryManifest(replica, memoryGeneration(home)));
  const record = (i: number) => JSON.stringify({ i, date: '2026-12-14', kind: 'user', text: '🍋'.repeat(160_000) }) + '\n';
  const next = `memories/${randomUUID()}`;
  for (const [generation, contents] of [['.', record(0)], ['.', record(0) + record(1)], [next, record(0)]]) {
    const target = join(home, generation, name), published = join(memoryDirectory(replica), name);
    atomicWrite(target, contents + '{"i":');
    atomicWrite(join(home, 'active-memory.json'), JSON.stringify(generation));
    const initial = plan(), file = initial.files[0];
    assert.equal(file.size, Buffer.byteLength(contents));
    const first = readMemoryChunk(home, generation, file, file.offset);
    assert.equal(first.length, 256 * 1024);
    stageMemoryChunk(replica, generation, name, file.offset, first);
    assert.throws(() => commitMemoryPlan(replica, initial), /Incomplete/);
    if (existsSync(published)) {
      markMemorySync(replica, 'offline');
      assert.equal(memoryGeneration(replica), '.');
      assert.equal((await new MemoryReplica(replica, seed, () => {}, 0).read()).root.length, generation === '.' ? 1 : 2);
    } else {
      assert.equal(existsSync(join(replica, 'active-memory.json')), false);
      assert.equal(existsSync(join(replica, 'sync.json')), false);
    }
    const resumed = plan(), rest = resumed.files[0];
    assert.equal(rest.offset, file.offset + first.length);
    for (let offset = rest.offset; offset < rest.size;) {
      const data = readMemoryChunk(home, generation, rest, offset);
      stageMemoryChunk(replica, generation, name, offset, data);
      offset += data.length;
    }
    commitMemoryPlan(replica, resumed);
    assert.equal(memoryGeneration(replica), generation);
    assert.equal(readFileSync(join(memoryDirectory(replica), name), 'utf8'), contents);
    assert.deepEqual(plan().files, []);
  }
});

test('chunk transfers reject private paths, out-of-order bytes and a mutable file changed mid-transfer', () => {
  const home = temp(), replica = temp();
  atomicWrite(join(home, 'AGENTS.md'), 'original');
  const plan = memoryPlan(home, memoryManifest(replica)), file = plan.files[0];
  for (const name of ['../usage.jsonl', 'main/../../config.json', 'runs/a.jsonl']) {
    assert.throws(() => readMemoryChunk(home, '.', { ...file, name }, 0), /Not a memory file/);
    assert.throws(() => stageMemoryChunk(replica, '.', name, 0, Buffer.of(1)), /Not a memory file/);
  }
  assert.throws(() => memoryManifest(replica, '../other'), /Invalid memory generation/);
  assert.throws(() => stageMemoryChunk(replica, '.', file.name, 1, Buffer.of(1)), /Replica changed/);
  atomicWrite(join(home, 'AGENTS.md'), 'modified');
  stageMemoryChunk(replica, '.', file.name, 0, readMemoryChunk(home, '.', file, 0));
  assert.throws(() => commitMemoryPlan(replica, plan), /changed/);
  assert.equal(existsSync(join(replica, 'AGENTS.md')), false);
});

test(`reliability: resume a growing replica across torn UTF-8 records and lost chunks (SEED=${traceSeed})`, async () => {
  const pick = random(), name = 'main/2026-12-14.jsonl';
  for (let i = 0; i < (soak ? 128 : 4); i++) {
    const home = temp(), replica = temp(), log = join(home, name), copy = join(replica, name);
    const text = '🍋"}\\\n'.repeat(1 + pick(75_000));
    const row = (i: number) => Buffer.from(JSON.stringify({ i, date: '2026-12-14', kind: 'user', text }));
    const first = row(0), next = row(1), partial = next.subarray(0, pick(next.length));
    atomicWrite(log, Buffer.concat([first, Buffer.of(10), partial]));
    const plan = () => memoryPlan(home, memoryManifest(replica));
    const initial = plan(), file = initial.files[0];
    assert.equal(file.size, first.length + 1, `torn row at byte ${partial.length}`);
    const bytes = readMemoryChunk(home, '.', file, 0);
    stageMemoryChunk(replica, '.', name, 0, bytes.subarray(0, 1 + pick(bytes.length)));
    assert.ok(!existsSync(copy));
    // While the link is down, the owner finishes its append, possibly without the final LF.
    appendFileSync(log, next.subarray(partial.length));
    if (pick(2)) appendFileSync(log, '\n');
    for (let retry = 0; ; retry++) {
      const resumed = plan(), tail = resumed.files[0];
      assert.equal(tail.size, readFileSync(log).length);
      let offset = tail.offset;
      while (offset < tail.size) {
        const chunk = readMemoryChunk(home, '.', tail, offset);
        stageMemoryChunk(replica, '.', name, offset, chunk);
        offset += chunk.length;
        if (retry < 2 && pick(2)) break;
      }
      if (offset < tail.size) { assert.ok(!existsSync(copy)); continue; }
      commitMemoryPlan(replica, resumed); break;
    }
    assert.deepEqual(readFileSync(copy), readFileSync(log));
    const reader = await new MemoryReplica(replica, seed, () => {}, 0).read();
    assert.equal(reader.root.length, 2);
    assert.ok(reader.text(1) === text);
    assert.deepEqual(plan().files, []);
  }
});

test('delta-staged log appends ignore stale deltas after a simulated post-commit crash', async () => {
  const home = temp(), replica = temp(), name = 'main/2026-12-16.jsonl';
  const row = (i: number, body: string) => JSON.stringify({ i, date: '2026-12-16T00:00:00.000Z', kind: 'user', text: body }) + '\n';
  atomicWrite(join(home, name), row(0, 'initial'));
  sync(home, replica);
  const firstSize = readFileSync(join(replica, name)).length;

  // Append a second message and sync normally via delta staging.
  appendFileSync(join(home, name), row(1, 'second '.repeat(10)));
  sync(home, replica);
  const secondSize = readFileSync(join(replica, name)).length;
  assert.ok(secondSize > firstSize);

  // Simulate a crash that left an old .<firstSize>.delta file on disk after the file already grew to secondSize.
  writeFileSync(join(replica, `${name}.${firstSize}.delta`), 'stale-bytes');
  assert.equal(memoryManifest(replica).staged?.[name], undefined);

  // A third message larger than the stale delta must sync from secondSize without skipping bytes.
  appendFileSync(join(home, name), row(2, 'third '.repeat(40)));
  sync(home, replica);
  assert.equal(readFileSync(join(replica, name), 'utf8'), readFileSync(join(home, name), 'utf8'));
  assert.equal((await readMemory(replica)).root.length, 3);
});

test('MemoryReader incrementally tails appended messages, summaries, and views, and falls back on shrink or rewrite', async () => {
  const home = temp(), replica = temp();
  await writeMemory(home, 'alpha', 'beta');
  sync(home, replica);

  const reader = new MemoryReader();
  const first = await reader.read(replica);
  assert.equal(first.root.length, 2);
  assert.equal(first.text(0), 'alpha');
  assert.equal(first.text(1), 'beta');

  // Append messages and summaries (plus updated view.json) — incremental tail must match a fresh readMemory().
  await writeMemory(home, 'gamma', 'delta');
  sync(home, replica);
  const tailed = await reader.read(replica);
  const fresh = await readMemory(replica);
  assert.equal(tailed, first, 'same-generation append updates the cached Memory in place');
  assert.equal(tailed.root.length, 4);
  assert.equal(tailed.render(), fresh.render());
  assert.deepEqual(tailed.entries(), fresh.entries());

  // A torn trailing line in main/ is skipped while partial, then picked up cleanly once completed.
  const mainFile = join(replica, 'main', readdirSync(join(replica, 'main')).sort().at(-1)!);
  const fullLine = JSON.stringify({ i: 4, kind: 'user', text: 'epsilon', date: '2026-12-16T00:00:00.000Z' }) + '\n';
  appendFileSync(mainFile, fullLine.slice(0, 20));
  assert.equal((await reader.read(replica)).root.length, 4);
  appendFileSync(mainFile, fullLine.slice(20));
  const completed = await reader.read(replica);
  assert.equal(completed.root.length, 5);
  assert.equal(completed.text(4), 'epsilon');

  // Replacing a log with shorter content triggers a clean full reload.
  writeFileSync(mainFile, readFileSync(mainFile, 'utf8').replace('alpha', 'a'));
  const reloaded = await reader.read(replica);
  assert.notEqual(reloaded, first);
  assert.equal(reloaded.text(0), 'a');
  assert.equal(reloaded.root.length, 5);
});

test('MemoryReplica.view skips loading the replica on cold start until newer messages sync', async () => {
  const home = temp(), replica = temp();
  await writeMemory(home, 'zero', 'one');
  sync(home, replica);
  const upToDateView = (await readMemory(home)).render();

  const cold = new MemoryReplica(replica, { view: upToDateView, generation: '.' }, () => {});
  assert.equal(await cold.view(), upToDateView);

  await writeMemory(home, 'two');
  sync(home, replica);
  const updated = await cold.view();
  assert.match(updated, /2\+1\|user: two/);
});

test('appendDelta precondition failure leaves dst untouched, while mid-write failure rolls back to base', () => {
  const dir = temp();
  const dst = join(dir, 'log.jsonl'), delta = join(dir, 'log.jsonl.10.delta');
  writeFileSync(dst, '0123456789EXTRA_DATA');
  writeFileSync(delta, 'abcde');

  // Precondition failure (dst.size !== base) must NOT enter rollback and must NOT truncate dst.
  assert.throws(() => appendDelta(dst, delta, 10, 5), /Replica changed/);
  assert.equal(readFileSync(dst, 'utf8'), '0123456789EXTRA_DATA');
  assert.equal(existsSync(delta), true);

  // Missing dst fails cleanly without leaking src.
  assert.throws(() => appendDelta(join(dir, 'missing.jsonl'), delta, 0, 5));

  // Mid-write failure after writing the first 256 KiB chunk rolls dst back to exact base via ftruncateSync.
  const baseData = 'base-header\n';
  writeFileSync(dst, baseData);
  writeFileSync(delta, Buffer.alloc(260 * 1024, 0x61));
  assert.throws(() => appendDelta(dst, delta, baseData.length, 300 * 1024), /Incomplete delta/);
  assert.equal(readFileSync(dst, 'utf8'), baseData);
});

test('unverified staged crash remnants are discarded, while durably checkpointed stages resume across restart', () => {
  const home = temp(), replica = temp();
  mkdirSync(join(home, 'main'), { recursive: true });
  const big = JSON.stringify({ i: 0, kind: 'user', text: 'x'.repeat(20_000), date: '2026-12-16T00:00:00.000Z' }) + '\n';
  writeFileSync(join(home, 'main', '2026-12-16.jsonl'), big);
  writeFileSync(join(home, 'view.json'), JSON.stringify({ parts: [[0, 0]] }));

  // 1. Simulate crash remnants written by a dead process (neither in liveStaged nor in staged.json).
  const part = join(replica, 'main', '2026-12-16.jsonl.part');
  mkdirSync(join(replica, 'main'), { recursive: true });
  writeFileSync(part, Buffer.alloc(1024, 0));
  assert.throws(() => stageMemoryChunk(replica, '.', 'main/2026-12-16.jsonl', 1024, Buffer.from('next')), /Replica changed/);
  assert.throws(() => commitMemoryPlan(replica, { generation: '.', files: [{ name: 'main/2026-12-16.jsonl', offset: 0, size: 1024 }] }), /Incomplete or changed/);
  assert.deepEqual(memoryManifest(replica).staged, {});
  assert.equal(existsSync(part), false, 'unverified .part crash remnant is discarded');

  // Same for an unverified .delta remnant against an already-synced log.
  sync(home, replica);
  const logFile = join(replica, 'main', '2026-12-16.jsonl');
  const baseSize = readFileSync(logFile).length;
  const unverifiedDelta = `${logFile}.${baseSize}.delta`;
  writeFileSync(unverifiedDelta, Buffer.alloc(50, 0));
  assert.deepEqual(memoryManifest(replica).staged, {});
  assert.equal(existsSync(unverifiedDelta), false, 'unverified .delta crash remnant is discarded');

  // 2. Durably checkpointed stage (via markMemorySync offline) resumes cleanly in a fresh process,
  //    but fails verification and is discarded if bytes are corrupted to the same length.
  const replica2 = temp();
  const half = Math.floor(big.length / 2);
  stageMemoryChunk(replica2, '.', 'main/2026-12-16.jsonl', 0, Buffer.from(big.slice(0, half)));
  markMemorySync(replica2, 'offline');
  assert.equal(existsSync(join(replica2, 'staged.json')), true);

  // Fresh process verifies staged.json (ino + size + sha256) and reports resumable offset.
  const probe = (dir: string) => JSON.parse(execFileSync(process.execPath, [
    '--import', 'tsx', '-e', `import { memoryManifest } from './src/replica-sync.ts'; console.log(JSON.stringify(memoryManifest(${JSON.stringify(dir)}).staged));`,
  ], { encoding: 'utf8' }).trim());
  assert.deepEqual(probe(replica2), { 'main/2026-12-16.jsonl': half });

  // Corrupting bytes in the checkpointed .part (keeping exact same length!) causes the fresh process to reject and discard it.
  const corruptPart = join(replica2, 'main', '2026-12-16.jsonl.part');
  const bytes = Buffer.from(readFileSync(corruptPart));
  bytes[0] ^= 0xff;
  writeFileSync(corruptPart, bytes);
  assert.deepEqual(probe(replica2), {});
  assert.equal(existsSync(corruptPart), false);
});

test('MemoryReader reloads on same-size atomic rename or same-size in-place log rewrite', async () => {
  const dir = temp();
  await writeMemory(dir, 'aaaaa', 'bbbbb');
  const reader = new MemoryReader();
  const first = await reader.read(dir);
  assert.equal(first.text(0), 'aaaaa');

  const mainFile = join(dir, 'main', readdirSync(join(dir, 'main'))[0]);
  const original = readFileSync(mainFile, 'utf8');

  // Same-size atomic rename (new inode, exact same byte length).
  const swapped = original.replace('aaaaa', 'zzzzz');
  assert.equal(Buffer.byteLength(swapped), Buffer.byteLength(original));
  const tmpFile = `${mainFile}.swap`;
  writeFileSync(tmpFile, swapped);
  renameSync(tmpFile, mainFile);
  const afterRename = await reader.read(dir);
  assert.notEqual(afterRename, first);
  assert.equal(afterRename.text(0), 'zzzzz');

  // Same-size in-place overwrite (same inode, exact same byte length, updated mtimeNs/ctimeNs).
  // Explicitly advance mtime so coarse filesystem clocks (e.g. Windows 15.6ms tick) don't mask the write.
  const rewritten = swapped.replace('bbbbb', 'yyyyy');
  assert.equal(Buffer.byteLength(rewritten), Buffer.byteLength(swapped));
  writeFileSync(mainFile, rewritten);
  const bumped = new Date(Date.now() + 2000);
  utimesSync(mainFile, bumped, bumped);
  const afterOverwrite = await reader.read(dir);
  assert.notEqual(afterOverwrite, afterRename);
  assert.equal(afterOverwrite.text(1), 'yyyyy');
});

test('logTailCount and MemoryReplica.view handle backwards calendar filenames from timezone or clock changes', async () => {
  const home = temp(), replica = temp();
  mkdirSync(join(home, 'main'), { recursive: true });
  // Message 0 is in 2026-12-16.jsonl; newer message 1 is in earlier calendar file 2026-12-15.jsonl.
  writeFileSync(join(home, 'main', '2026-12-16.jsonl'), JSON.stringify({ i: 0, kind: 'user', text: 'first', date: '2026-12-16T01:00:00.000Z' }) + '\n');
  writeFileSync(join(home, 'main', '2026-12-15.jsonl'), JSON.stringify({ i: 1, kind: 'user', text: 'second', date: '2026-12-15T23:00:00.000Z' }) + '\n');
  writeFileSync(join(home, 'view.json'), JSON.stringify({ parts: [[0, 0], [0, 1]] }));
  sync(home, replica);

  assert.equal(logTailCount(replica), 2);
  const staleFrozen = '<chat>\n0+1|user: first\n</chat>';
  const cold = new MemoryReplica(replica, { view: staleFrozen, generation: '.' }, () => {});
  const rendered = await cold.view();
  assert.notEqual(rendered, staleFrozen);
  assert.match(rendered, /^1\+1\|/m);
});
