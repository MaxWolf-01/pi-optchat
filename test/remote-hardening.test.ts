import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, renameSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isWindows, profileSocket, ProfileBusyError } from '../src/profiles.ts';
import { Outbox } from '../src/remote/outbox.ts';
import { listen, receive, type Event } from '../src/remote/protocol.ts';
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

test('receive decodes multi-MB frames with split UTF-8 across chunks and rejects oversize frames', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'proto-')), sock = profileSocket(dir, 'remote');
  const got: { text: string }[] = [], warnings: string[] = [];
  const server = createServer(socket => receive<{ text: string }>(socket, frame => { got.push(frame); }, msg => warnings.push(msg)));
  await new Promise<void>(resolve => server.listen(sock, resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); removeDir(dir); });

  const client = createConnection(sock);
  await once(client, 'connect');
  const text = '🍋hello🌍'.repeat(200_000); // ~2.6 MB with 4-byte UTF-8 chars
  const payload = Buffer.from(`${JSON.stringify({ text })}\n${JSON.stringify({ text: 'second' })}\n`);
  // Slice on an odd prime stride so multi-byte UTF-8 sequences split across chunks.
  for (let off = 0; off < payload.length; off += 49_157) {
    if (!client.write(payload.subarray(off, Math.min(payload.length, off + 49_157)))) await once(client, 'drain');
  }
  const deadline = Date.now() + 5000;
  while (got.length < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.equal(got.length, 2);
  assert.equal(got[0].text, text);
  assert.equal(got[1].text, 'second');
  assert.deepEqual(warnings, []);

  // Oversize frame (> 4,000,000 bytes without a newline) destroys the socket without invoking the handler.
  client.on('error', () => {});
  const closed = new Promise<void>(resolve => client.once('close', () => resolve()));
  const oversize = Buffer.alloc(65_536, 0x61);
  for (let sent = 0; sent < 4_200_000 && !client.destroyed; sent += oversize.length) client.write(oversize);
  await closed;
  assert.equal(got.length, 2);
});
