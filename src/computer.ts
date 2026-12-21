import { execFile } from 'node:child_process';
import { accessSync, constants, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { record } from './core/cache.ts';
import { lockProfile, ProfileBusyError } from './profiles.ts';

// Opt out per process, without changing the user's standalone Cua Driver preferences.
export const DRIVER_ENV = { CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false' };

function check(binary: string, args: string[], signal?: AbortSignal) {
  return new Promise<unknown>((resolve, reject) => {
    execFile(binary, args, { env: { ...process.env, ...DRIVER_ENV }, signal, timeout: args[0] === 'doctor' ? 15_000 : 3_000, killSignal: 'SIGKILL', windowsHide: true }, (error, stdout, stderr) => {
      if (error?.killed) return reject(new Error('Cua Driver check timed out.'));
      // A missing permission can itself cause a nonzero exit. Prefer the structured response.
      if (stdout.includes('permissions_pending') || stderr.includes('permissions_pending')) return reject(new Error('permissions_pending'));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(error ?? new Error('Invalid response from Cua Driver.')); }
    });
  });
}

export interface ComputerStatus {
  os: string;
  installed: boolean;
  ready: boolean;
  binary?: string;
  permissions?: { accessibility: boolean; screenRecording: boolean };
  issue?: string;
}

export interface ComputerHost {
  os: string;
  home: string;
  path: string[];
  executable(path: string): boolean;
  /** Run a bounded, read-only CLI check and parse its JSON. */
  check(binary: string, args: string[], signal?: AbortSignal): Promise<unknown>;
}

const defaultHost: ComputerHost = {
  os: process.platform, home: homedir(), path: (process.env.PATH ?? '').split(delimiter),
  executable(path) {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
    catch { return false; }
  },
  async check(binary, args, signal) {
    for (let attempt = 0; ; attempt++) {
      try { return await check(binary, args, signal); }
      catch (error) {
        if (attempt >= 2 || !String(error).includes('permissions_pending')) throw error;
        await delay(250, undefined, { signal });
      }
    }
  },
};

export async function probeComputer({ os, home, path, executable, check }: ComputerHost = defaultHost, signal?: AbortSignal): Promise<ComputerStatus> {
  const mac = os === 'darwin', name = os === 'win32' ? 'cua-driver.exe' : 'cua-driver';
  const app = 'Applications/CuaDriver.app/Contents/MacOS';
  const dirs = [...mac ? [join('/', app), join(home, app)] : [], join(home, '.local', 'bin'), ...path.filter(Boolean)];
  const binary = dirs.map(dir => join(dir, name)).find(executable);
  if (!binary) return { os, installed: false, ready: false, issue: 'Cua Driver is not installed.' };
  const found = { os, installed: true, binary };
  try {
    if (!mac) {
      const report = await check(binary, ['doctor', '--json'], signal);
      // Doctor treats a headless Linux session as a warning, even though it cannot drive windows.
      if (os === 'linux' && !(record(report) && Array.isArray(report.probes)
        && report.probes.some(p => record(p) && p.label === 'display server' && p.status === 'ok'))) {
        return { ...found, ready: false, issue: 'Cua Driver needs a working display server. Check DISPLAY or WAYLAND_DISPLAY in this session.' };
      }
      if (record(report) && report.ok === true) return { ...found, ready: true };
      return { ...found, ready: false, issue: 'Run cua-driver doctor to check this desktop.' };
    }
    // Unlike `call check_permissions`, status works with a cold daemon, under its own TCC identity.
    const status = await check(binary, ['permissions', 'status', '--json'], signal);
    if (!record(status) || typeof status.accessibility !== 'boolean' || typeof status.screen_recording !== 'boolean') {
      return { ...found, ready: false, issue: 'Could not read Cua Driver permissions.' };
    }
    const permissions = { accessibility: status.accessibility, screenRecording: status.screen_recording };
    return permissions.accessibility && permissions.screenRecording ? { ...found, ready: true, permissions }
      : { ...found, ready: false, permissions, issue: 'Cua Driver needs Accessibility and Screen Recording. Run cua-driver permissions grant.' };
  } catch (error) {
    return { ...found, ready: false, issue: error instanceof Error ? error.message : String(error) };
  }
}

/** Shared across profiles and OPTCHAT_HOME overrides; like a profile, the desktop has one live owner. */
export async function lockDesktop(profile: string, id: string) {
  const dir = join(homedir(), '.optchat', 'desktop');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const unlock = await lockProfile(dir, `${profile} · run ${id} · PID ${process.pid}`);
    let released: Promise<void> | undefined;
    return () => released ??= unlock();
  } catch (error) {
    if (error instanceof ProfileBusyError) throw new Error(`Desktop in use by ${error.owner}.`);
    throw new Error(`Desktop lock: ${error instanceof Error ? error.message.replace(/^Profile lock /, '') : String(error)}`, { cause: error });
  }
}
