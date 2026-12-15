import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReportBatch } from '../src/report-batch.ts';

test('a batch journals and delivers in spawn order, clearing the original hold only after delivery', () => {
  const ids = ['a', 'b', 'c'];
  const batch = new ReportBatch(ids);
  ids.shift(); // Reusing the launch list must not change the journal key or the slots.
  const writes: [string, string[]][] = [];
  const hold = (key: string, texts: string[]) => writes.push([key, texts]);
  const c = { id: 'c', text: 'Done' }, a = { id: 'a', text: 'Paused' }, b = { id: 'b', text: 'Done' };
  assert.equal(batch.collect(c, hold), undefined);
  assert.equal(batch.collect(a, hold), undefined);
  assert.deepEqual(batch.collect(b, hold), [a, b, c]);
  assert.deepEqual(writes, [['a', ['Done']], ['a', ['Paused', 'Done']]]);
  batch.delivered();
  assert.deepEqual(writes.at(-1), ['a', []]);
});

test('a report needs an unfilled slot in a nonempty batch', () => {
  assert.throws(() => new ReportBatch([]), /empty/);
  const batch = new ReportBatch(['a', 'b']);
  const a = { id: 'a', text: 'First' }, b = { id: 'b', text: 'Last' };
  batch.collect(a);
  assert.throws(() => batch.collect({ id: 'other', text: 'Unknown' }), /not in this report batch/);
  assert.throws(() => batch.collect({ id: 'a', text: 'Again' }), /already reported/);
  assert.deepEqual(batch.collect(b), [a, b]);
});

test('detaching workers frees the original group and never emits an empty report', () => {
  const batch = new ReportBatch(['a', 'b', 'c']);
  const done = { id: 'b', text: 'done' };
  assert.equal(batch.collect(done), undefined);
  assert.equal(batch.drop('a'), undefined);
  assert.deepEqual(batch.drop('c'), [done]);
  assert.equal(new ReportBatch(['a']).drop('a'), undefined);
});
