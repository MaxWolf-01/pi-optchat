import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Memory } from '../src/memory.ts';
import { PendingReports, reportReceipt } from '../src/pending-reports.ts';
import { removeDir } from './support.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-reports-')), file = join(dir, 'pending-reports.json');
  const memory = new Memory(dir, async () => 'summary');
  t.after(async () => { await memory.close(); removeDir(dir); });
  const saved = (): unknown => JSON.parse(readFileSync(file, 'utf8'));
  const open = () => {
    const reports = new PendingReports(dir);
    reports.recover(memory);
    return reports;
  };
  return { memory, file, saved, open };
}

test('recovery keeps quiet starts and partial groups, not Pi queue state or reports logged before the crash', t => {
  const { memory, saved, open } = fixture(t);
  const reports = open();
  const start = reports.record('window started', memory, { quiet: true });
  assert.ok(start);
  reports.beginSend(start, true);
  reports.hold('group', ['one']);
  const logged = reports.record('logged', memory);
  assert.ok(logged);
  reports.beginSend(logged, true);
  reports.hold('group', ['one', 'two']);
  memory.append('work', 'logged', undefined, reportReceipt(logged)); // crash before acknowledgement
  assert.deepEqual(saved(), [{ text: 'window started', quiet: true }, { text: 'logged' }, { text: 'one\n\ntwo', count: 2, batch: 'group' }]);
  const recovered = open();
  assert.deepEqual(recovered.ready.map(r => r.text), ['window started', 'one\n\ntwo']);
  assert.ok(recovered.isQuiet(reportReceipt(start)));
  assert.deepEqual(recovered.steered, []);
  assert.deepEqual(saved(), [{ text: 'window started', quiet: true }, { text: 'one\n\ntwo', count: 2 }]);
});

test('a busy turn promotes quiet reports once; retrying at settle clears the steer even for a quiet report', t => {
  const { memory, open } = fixture(t);
  const reports = open();
  const quiet = reports.record('window started', memory, { quiet: true });
  const first = reports.record('first', memory), second = reports.record('second', memory);
  assert.ok(quiet && first && second);
  assert.deepEqual(reports.beginSend(quiet, true), [quiet]);
  assert.deepEqual(reports.steered, []);
  assert.deepEqual(reports.beginSend(first, true), [quiet, first]);
  assert.deepEqual(reports.beginSend(second, true), [second]);
  reports.acknowledge(reportReceipt(first));
  assert.deepEqual(reports.steered, [quiet, second]);
  for (const report of reports.steered) assert.deepEqual(reports.beginSend(report, false), [report]);
  assert.deepEqual(reports.steered, []);
  assert.deepEqual(reports.ready, [quiet, second], 'retry is not an acknowledgement');
});

test('a batch hold survives a matching acknowledgement and clears independently of other holds', t => {
  const { memory, saved, open } = fixture(t);
  const reports = open();
  reports.hold('a', ['done']);
  reports.hold('b', ['waiting']);
  assert.equal(reports.length, 2, 'holds still block import');
  assert.deepEqual(reports.ready, []);
  assert.equal(reports.record('done', memory, { once: true }), undefined);
  reports.record('done', memory);
  reports.acknowledge(reportReceipt({ text: 'done' }));
  assert.deepEqual(reports.ready, []);
  assert.equal(reports.receiptFor({ text: 'done' }, memory, [reportReceipt({ text: 'done' })]), undefined, 'the held copy is not a second delivery');
  reports.hold('b', []);
  assert.deepEqual(saved(), [{ text: 'done', count: 1, batch: 'a' }]);
  reports.hold('a', []);
  assert.deepEqual(saved(), []);
});

test('a retried steer is suppressed but distinct reports with identical text are acknowledged one at a time', t => {
  const { memory, saved, open } = fixture(t);
  const reports = open(), done = { text: 'done' }, receipt = reportReceipt(done);
  reports.record('done', memory, { once: true });
  assert.equal(reports.record('done', memory, { once: true }), undefined);
  assert.equal(reports.receiptFor(done, memory, ['input-id', reportReceipt({ text: 'other' })]), receipt);
  assert.equal(reports.receiptFor(done, memory, [receipt]), undefined);
  reports.record('done', memory, { count: 2 });
  assert.equal(reports.receiptFor(done, memory, [receipt]), receipt);
  assert.equal(reports.receiptFor(done, memory, [receipt, receipt]), undefined);
  memory.append('work', 'done', undefined, receipt);
  reports.acknowledge(receipt);
  assert.deepEqual(saved(), [{ text: 'done', count: 2 }]);
  assert.equal(reports.receiptFor(done, memory, []), receipt);
  reports.acknowledge(receipt);
  assert.equal(reports.receiptFor(done, memory, []), undefined);
  assert.equal(reports.record('done', memory, { once: true }), undefined);
  assert.deepEqual(saved(), []);
});

test('old string journals recover by receipt, not by matching text in memory', t => {
  const { memory, file, saved, open } = fixture(t);
  memory.append('user', 'keep');
  memory.append('work', 'logged', undefined, 'report:7baa99652be2c7c7a89cd84eb9dd6b2cbd5f72217a229fdf08dfdd23eed637bb');
  writeFileSync(file, JSON.stringify(['keep', 'logged', { text: 'newer', quiet: false }]));
  const reports = open();
  assert.deepEqual(saved(), [{ text: 'keep' }, { text: 'newer', quiet: false }]);
  assert.equal(reports.receiptFor({ text: 'not journaled' }, memory, []), reportReceipt({ text: 'not journaled' }));
});

test('broken JSON and malformed entries fail without overwriting the journal', t => {
  const { file, open } = fixture(t);
  for (const entry of [null, {}, { text: 1 }, { text: 'bad', id: 1 }, { text: 'bad', count: '2' }, { text: 'bad', quiet: 1 }]) {
    const raw = JSON.stringify(['ok', entry]);
    writeFileSync(file, raw);
    assert.throws(open, /Invalid pending report journal/);
    assert.equal(readFileSync(file, 'utf8'), raw);
  }
  writeFileSync(file, '{}');
  assert.throws(open, /Invalid pending report journal/);
  writeFileSync(file, '[');
  assert.throws(open, SyntaxError);
  assert.equal(readFileSync(file, 'utf8'), '[');
});

test('a failed journal write changes neither pending deliveries nor pending steers', t => {
  const { memory, file, saved, open } = fixture(t);
  const reports = open();
  const sent = reports.record('sent', memory);
  assert.ok(sent);
  reports.beginSend(sent, true);
  reports.hold('group', ['partial']);
  const before = saved(), receipt = reportReceipt(sent);
  memory.append('work', sent.text, undefined, receipt);
  const blocker = `${file}.${process.pid}.tmp`;
  mkdirSync(blocker); // atomicWrite cannot create its temporary file.
  assert.throws(() => reports.record('new', memory));
  assert.throws(() => reports.hold('group', []));
  assert.throws(() => reports.acknowledge(receipt));
  assert.throws(() => reports.recover(memory));
  assert.deepEqual(reports.ready, [sent]);
  assert.deepEqual(reports.steered, [sent]);
  assert.equal(reports.length, 2);
  assert.deepEqual(saved(), before);
  rmdirSync(blocker);
  reports.acknowledge(receipt);
  assert.deepEqual(saved(), [{ text: 'partial', count: 1, batch: 'group' }]);
});

test('event retries deduplicate before logging and after a crash, independently of same-text deliveries', t => {
  const { memory, open } = fixture(t);
  const reports = open(), text = 'done';
  const first = reports.record(text, memory, { id: 'a' });
  assert.ok(first);
  assert.equal(reports.record('retry', memory, { id: 'a' }), undefined);
  const second = reports.record(text, memory, { id: 'b', once: true });
  assert.ok(second);
  assert.ok(reports.record(text, memory, { once: true }));
  const receipt = reports.receiptFor(first, memory, []);
  assert.ok(receipt);
  assert.equal(reports.receiptFor(first, memory, [receipt]), undefined);
  assert.equal(reports.receiptFor(second, memory, [receipt]), reportReceipt(second));
  memory.append('work', text, undefined, receipt); // crash before acknowledgement
  assert.equal(reports.receiptFor(first, memory, []), undefined);
  const recovered = open();
  assert.deepEqual(recovered.ready.map(r => r.id), ['b', undefined]);
  assert.equal(recovered.record('retry', memory, { id: 'a' }), undefined);
  assert.equal(recovered.record('retry', memory, { id: 'b' }), undefined);
  assert.equal(recovered.receiptFor(first, memory, []), undefined);
  recovered.acknowledge(reportReceipt(second));
  assert.deepEqual(recovered.ready.map(r => r.id), [undefined]);
});
