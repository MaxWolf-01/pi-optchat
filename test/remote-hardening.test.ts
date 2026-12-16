import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindSocket, profileSocket, ProfileBusyError } from '../src/profiles.ts';
import { Outbox } from '../src/remote/outbox.ts';
import type { Event } from '../src/remote/protocol.ts';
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

test('a live worker socket is busy even though it never sends an owner greeting', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'probe-')), path = profileSocket(dir, 'remote');
  const close = await bindSocket(createServer(socket => socket.resume()), path);
  t.after(async () => { await close(); removeDir(dir); });
  await assert.rejects(bindSocket(createServer(), path, 'liveness'), ProfileBusyError);
});
