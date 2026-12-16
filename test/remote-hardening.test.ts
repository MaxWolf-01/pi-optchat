import assert from 'node:assert/strict';
import { mkdtempSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isWindows, profileSocket, ProfileBusyError } from '../src/profiles.ts';
import { Outbox } from '../src/remote/outbox.ts';
import { listen, type Event } from '../src/remote/protocol.ts';
import { removeDir } from './support.ts';

test('an oversized batch remains replayable after restart and does not block the next report', t => {
  const dir = mkdtempSync(join(tmpdir(), 'outbox-')), sent: Event[] = [];
  t.after(() => removeDir(dir));
  const open = () => new Outbox(dir, event => sent.push(event));
  // Shorter than the limit before encoding, larger than it on the wire.
  const text = `[deadbeef · Build] ${'\0'.repeat(700_000)}\n\n[12345678] Checked`;
  const worker = open();
  worker.record({ text, count: 2, parent: 'window' });
  worker.record({ text: 'Next report' });
  const restarted = open();
  restarted.replay();
  const [first, replay] = sent;
  assert.ok(JSON.stringify({ kind: 'event', event: first }).length < 4_000_000);
  assert.match(first.text, /zoom\("deadbeef"\).*zoom\("12345678"\)/);
  assert.equal(first.parent, 'window');
  assert.equal(first.count, 2);
  assert.deepEqual(replay, first);
  restarted.ack(replay.seq);
  assert.equal(sent.at(-1)?.text, 'Next report');
});

test('a remote listener replaces a stale socket but refuses a live one without an owner greeting', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-'));
  const open = () => listen(dir, socket => socket.resume());
  if (!isWindows) {
    // Move the socket before close so the OS leaves the same dead entry as after a crash.
    const close = await open(), path = profileSocket(dir, 'remote'), stale = join(dir, 'stale');
    renameSync(path, stale);
    await close();
    renameSync(stale, path);
  }
  const close = await open();
  t.after(async () => { await close(); removeDir(dir); });
  await assert.rejects(open(), ProfileBusyError);
});
