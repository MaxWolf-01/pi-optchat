import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Type, type Static } from 'typebox';
import * as sdk from '@earendil-works/pi-coding-agent';
import { record } from './core/cache.ts';
import { result } from './core/tools.ts';
import { abortable, startChild, taskSchema, type ChildContext } from './child-session.ts';
import { shrinkToolImages } from './images.ts';
import { DRIVER_ENV, lockDesktop, probeComputer } from './computer.ts';
import type { ProfileConfig } from './profiles.ts';
import { COMPUTER, computerHint } from './prompts.ts';

/** One background check per profile owner, shared by all its delegating sessions. */
export function computerAvailability(probe = probeComputer, signal?: AbortSignal) {
  let nextCheck = 0, ready = false, initial: Promise<void> | undefined;
  function check() {
    if (signal?.aborted || typeof sdk.createMcpExtension !== 'function') return false;
    if (Date.now() >= nextCheck) {
      const first = nextCheck === 0;
      nextCheck = Infinity;
      const pending = probe(undefined, signal).then(status => { ready = status.ready; }, () => { ready = false; }).finally(() => {
        nextCheck = Date.now() + (ready ? 60_000 : 30_000);
      });
      // Share one startup budget. A slow driver can still finish in the background, as do all rechecks.
      if (first) initial = abortable(pending, AbortSignal.timeout(2_000)).finally(() => { initial = undefined; });
    }
    return ready;
  }
  return { check, get initial() { return initial; } };
}

const LOCAL = taskSchema('computer');
export const HOME_COMPUTER = Type.Object({ ...LOCAL.properties, machine: Type.Optional(Type.String({ minLength: 1,
  description: 'Remote desktop; cwd is resolved there, defaulting to the worker directory. Omit for local.' })) });
export type ComputerTask = Static<typeof HOME_COMPUTER>;

/** Like spawn, the schema changes only when the first remote target arrives or the last leaves. */
export function computerTool(pi: Pick<sdk.ExtensionAPI, 'registerTool' | 'getActiveTools' | 'setActiveTools'>,
  launch: (task: ComputerTask, cwd: string, signal?: AbortSignal) => Promise<string>) {
  let registered: typeof LOCAL | undefined;
  return (local: boolean, machines: string[] = []) => {
    const tools = pi.getActiveTools();
    const active = (local || machines.length > 0) && tools.includes('spawn');
    const parameters = machines.length ? HOME_COMPUTER : LOCAL;
    if (active && registered !== parameters) {
      pi.registerTool({ name: 'computer', label: 'Computer use', parameters, defaultActive: false,
        description: 'Delegate one task to a subagent with desktop, browser, file and shell tools. Returns its ID immediately; tell steers or resumes it, zoom(id) reads its chat, and its report arrives automatically.',
        execute: async (_id, args, signal, _update, ctx) => result(`Started: ${await launch(args, ctx.cwd, signal)}. Its report will arrive automatically.`),
      });
      registered = parameters;
      // Pi's registry refresh can reactivate allowlisted tools that were disabled for this turn.
      pi.setActiveTools(tools);
    }
    if (!registered) return '';
    if (tools.includes('computer') !== active) pi.setActiveTools(active ? [...tools, 'computer'] : tools.filter(name => name !== 'computer'));
    return active && pi.getActiveTools().includes('computer') ? computerHint(local, machines) : '';
  };
}

const exposure = { apps: 'direct', computer: 'direct', browser: 'direct' } as const;
const SERVER = 'optchat_cua';
const PREFIX = `mcp__${SERVER}__`;
const REQUIRED = [`${PREFIX}apps`, `${PREFIX}computer`]; // Bounded manifests may omit browser.

/** Pi silently prefers mcp.json over extension registrations, comparing namespaces with '-' mapped to '_'.
 * Its /mcp status lists the override but getMcpServers() still shows our registration. Check before binding. */
function checkNamespace(cwd: string) {
  for (const path of [join(sdk.getAgentDir(), 'mcp.json'), join(cwd, sdk.CONFIG_DIR_NAME, 'mcp.json')]) {
    if (!existsSync(path)) continue;
    const raw = readFileSync(path, 'utf8');
    let config: unknown;
    try { config = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { continue; } // Pi ignores invalid JSON too.
    if (!record(config) || !record(config.mcpServers)) continue;
    const clash = Object.keys(config.mcpServers).find(name => name.replaceAll('-', '_') === SERVER);
    if (clash) throw new Error(`MCP server "${clash}" in ${path} overrides OptChat's Cua Driver. Rename that server before using computer.`);
  }
}

export function requireComputer(enabled: boolean | undefined, builtins?: Iterable<string>) {
  if (!enabled) throw new Error('Local computer use is disabled.');
  if (typeof sdk.createMcpExtension !== 'function') throw new Error('Computer use needs a Pi version with built-in MCP support.');
  if (!new Set(builtins).has('mcp')) throw new Error('Computer use requires Pi’s MCP extension. Check --no-mcp and your builtin settings.');
}

// macOS uses the shared app daemon; its policy is fixed at daemon startup.
export function mcpEnvironment(os: string, mode: ProfileConfig['computerPermissionMode']) {
  if (os === 'darwin' || !mode) return DRIVER_ENV;
  return { ...DRIVER_ENV, CUA_DRIVER_PERMISSION_MODE: mode,
    ...mode === 'unrestricted' && { CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: '1' } };
}

/** Add Cua to Pi’s existing MCP extension. Only this session owns the desktop. */
export async function openComputerSession(o: ChildContext, profile: string, mode: ProfileConfig['computerPermissionMode'], probe = probeComputer) {
  o.signal?.throwIfAborted();
  checkNamespace(o.directory);
  const release = await lockDesktop(profile, o.id);
  try {
    const status = await probe(undefined, o.signal);
    o.signal?.throwIfAborted();
    if (!status.ready || !status.binary) throw new Error(status.issue ?? 'Cua Driver is not ready.');
    const command = status.binary;
    return await startChild(o, {
      autoResize: false,
      excludeTools: ['spawn', 'computer', 'tell', 'models', 'peers'],
      setup(pi) {
        // Shutdown handlers run in order: disconnect the driver before another task can claim the desktop.
        pi.on('session_shutdown', release);
        pi.registerMcpServer(SERVER, { command, args: ['mcp'], exposure: 'hidden', toolExposure: exposure,
          env: mcpEnvironment(process.platform, mode),
        });
        // Only Cua screenshots need native click coordinates; keep the normal limits on other tools.
        pi.on('tool_result', (event, ctx) => event.toolName.startsWith(PREFIX) ? undefined : shrinkToolImages(event, ctx));
        return () => COMPUTER;
      },
      async ready(session) {
        await awaitDesktop(session, o.signal);
        o.signal?.throwIfAborted();
        const { computerUse, computerLocal } = o.settings();
        if (!computerUse || !computerLocal) throw new Error('Local computer use is disabled.');
      },
    });
  } catch (error) { await release(); throw error; }
}

/** bindExtensions starts the stdio handshake in the background. Don't let the first request race it. */
async function awaitDesktop(session: sdk.AgentSession, signal?: AbortSignal) {
  signal?.throwIfAborted();
  session.agent.toolExecution = 'sequential';
  const deadline = Date.now() + 10_000;
  while (!REQUIRED.every(name => session.agent.state.tools.some(tool => tool.name === name))) {
    if (Date.now() >= deadline) throw new Error('Cua Driver did not register apps and computer within 10 seconds. Check cua-driver doctor.');
    await delay(25, undefined, { signal });
  }
}
