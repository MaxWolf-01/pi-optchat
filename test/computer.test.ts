import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { probeComputer, type ComputerHost, lockDesktop } from '../src/computer.ts';
import { computerAvailability, computerTool, mcpEnvironment } from '../src/computer-session.ts';
import { profileSocket } from '../src/profiles.ts';

const host: ComputerHost = {
  os: 'darwin', home: '/me', path: ['/bin'], executable: () => true,
  check: async (_path, args) => {
    assert.deepEqual(args, ['permissions', 'status', '--json']);
    return { daemon_running: false, accessibility: true, screen_recording: true };
  },
};

test('probe prefers the Mac app and reads its own grants even when the daemon is cold', async () => {
  const found = await probeComputer(host);
  assert.equal(found.binary, join('/Applications/CuaDriver.app/Contents/MacOS/cua-driver'));
  assert.equal(found.ready, true);
  assert.equal(found.daemon?.running, false);
  const denied = await probeComputer({ ...host, executable: p => p.startsWith(join('/me/')),
    check: async () => ({ accessibility: true, screen_recording: false }) });
  assert.equal(denied.binary, join('/me/Applications/CuaDriver.app/Contents/MacOS/cua-driver'));
  assert.equal(denied.ready, false);
  assert.equal(denied.permissions?.screenRecording, false);
  const failed = await probeComputer({ ...host, executable: p => p.startsWith(join('/bin/')), check: async () => { throw new Error('timeout'); } });
  assert.equal(failed.binary, join('/bin/cua-driver'));
  assert.equal(failed.issue, 'timeout');
  assert.equal(failed.ready, false);
  assert.equal((await probeComputer({ ...host, executable: () => false })).installed, false);
});

test('live Mac policy comes from status; only the daemon command reveals the standard-mode launch grant', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mac-'));
  mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
  writeFileSync(join(home, 'Library/LaunchAgents/com.trycua.cua-driver.plist'), '');
  const probe = (mode: string, argv?: string) => probeComputer({ ...host, home, check: async (binary, args) => {
    if (args[0] === 'permissions') return { accessibility: true, screen_recording: true, daemon_running: true };
    if (args[0] === 'status') return `Cua Driver daemon is running\n  pid: 123\n  permission mode: ${mode} (built_in_default)`;
    if (binary === '/bin/ps' && args.includes('123') && argv) return argv;
    throw new Error('unavailable');
  } });
  assert.deepEqual((await probe('standard', '/Applications/CuaDriver.app/Contents/MacOS/cua-driver serve --grant existing-profile')).daemon,
    { running: true, pid: 123, mode: 'standard', existingProfileGrant: true, launchAgent: true });
  assert.equal((await probe('standard', 'cua-driver serve')).daemon?.existingProfileGrant, false);
  assert.equal((await probe('standard')).daemon?.existingProfileGrant, undefined);
  assert.equal((await probe('unrestricted')).daemon?.mode, 'unrestricted');
  assert.equal((await probe('future')).daemon?.mode, undefined);
});

test('missing Mac diagnostics never block an otherwise usable desktop', async () => {
  const status = await probeComputer({ ...host, check: async (_, args) => {
    if (args[0] === 'permissions') return { accessibility: true, screen_recording: true, daemon_running: true };
    throw new Error('timeout');
  } });
  assert.equal(status.ready, true);
  assert.equal(status.daemon?.running, true);
  assert.equal(status.daemon?.mode, undefined);
});

test('only explicit unrestricted MCP launches on Linux and Windows acknowledge the approval bypass', () => {
  const telemetry = { CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false' };
  for (const os of ['linux', 'win32']) {
    assert.deepEqual(mcpEnvironment(os, 'unrestricted'), { ...telemetry,
      CUA_DRIVER_PERMISSION_MODE: 'unrestricted', CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: '1' });
    for (const mode of ['standard', 'bounded'] as const) {
      assert.deepEqual(mcpEnvironment(os, mode), { ...telemetry, CUA_DRIVER_PERMISSION_MODE: mode });
    }
    assert.deepEqual(mcpEnvironment(os, undefined), telemetry);
  }
  assert.deepEqual(mcpEnvironment('darwin', 'unrestricted'), telemetry);
});

test('Linux and Windows use doctor --json and fail closed on errors or a timeout', async () => {
  for (const os of ['linux', 'win32']) {
    const result = await probeComputer({ ...host, os, check: async (_, args) => {
      assert.deepEqual(args, ['doctor', '--json']);
      return { ok: true, probes: [{ label: 'display server', status: 'ok' }] };
    } });
    assert.equal(result.ready, true);
    assert.equal(result.binary, join(host.home, '.local', 'bin', os === 'win32' ? 'cua-driver.exe' : 'cua-driver'));
    const denied = await probeComputer({ ...host, os, check: async () => ({ ok: false }) });
    assert.equal(denied.ready, false);
    const slow = await probeComputer({ ...host, os, check: async () => { throw new Error('timeout'); } });
    assert.equal(slow.ready, false);
    assert.equal(slow.issue, 'timeout');
  }
});

test('Linux requires a successful display probe even when doctor reports overall success', async () => {
  for (const probes of [undefined, [], [{ label: 'display server', status: 'warn' }]]) {
    const status = await probeComputer({ ...host, os: 'linux', check: async () => ({ ok: true, probes }) });
    assert.equal(status.ready, false);
    assert.match(status.issue ?? '', /DISPLAY/);
  }
});

test('Main advertises computer only when ready and backs off between failed checks', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const names: string[] = [];
  let tools = ['zoom', 'spawn'], checks = 0;
  const pi = { registerTool(tool: { name: string }) { names.push(tool.name); }, getActiveTools: () => tools,
    setActiveTools(next: string[]) { tools = next; } };
  const available = computerAvailability(() => { checks++; return probeComputer({ ...host, executable: () => checks > 1 }); });
  const update = computerTool(pi, async () => 'id');
  const sync = (enabled: boolean) => update(enabled && available.check());
  assert.equal(sync(false), '');
  assert.equal(checks, 0);
  assert.equal(sync(true), '');
  assert.equal(sync(true), '', 'a pending check never blocks Main or duplicates the probe');
  await setImmediate();
  assert.equal(checks, 1);
  assert.equal(sync(true), '');
  assert.equal(checks, 1, 'do not run doctor on every turn');
  now += 30_000;
  assert.equal(sync(true), '');
  assert.deepEqual(names, []);
  await setImmediate();
  assert.match(sync(true), /desktop/);
  assert.deepEqual(tools, ['zoom', 'spawn', 'computer']);
  assert.equal(sync(false), '');
  assert.deepEqual(tools, ['zoom', 'spawn']);
  assert.equal(checks, 2);
});

test('the first turn can use the startup check, but a slow probe gets just one bounded wait', async t => {
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof probeComputer>>>();
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const availability = computerAvailability(() => slow.promise);
  assert.equal(availability.check(), false);
  assert.ok(availability.initial);
  deadline.abort();
  await availability.initial;
  assert.equal(availability.check(), false);
  assert.equal(timeout.mock.callCount(), 1);
  slow.resolve(await probeComputer(host));
  await setImmediate();
  assert.equal(availability.check(), true, 'the timeout did not cancel the background result');
});

test('desktop is held across profiles until release, recovering a stale socket', async () => {
  const unlock = await lockDesktop('alpha', 'abc123');
  try { await assert.rejects(lockDesktop('beta', 'def456'), /alpha · run abc123/); }
  finally { await unlock(); }
  if (process.platform !== 'win32') {
    const path = profileSocket(join(homedir(), '.optchat', 'desktop'));
    execFileSync(process.execPath, ['-e', `require('node:net').createServer().listen(process.argv[1], () => process.exit(0))`, path]);
  }
  await (await lockDesktop('beta', 'def456'))();
});
