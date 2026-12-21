import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, getAgentDir, type AgentSession, type ExtensionAPI, type InlineExtension, type ModelRegistry, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import * as sdk from '@earendil-works/pi-coding-agent';
import type { Api, Model } from '@earendil-works/pi-ai';
import { Type, type Static } from 'typebox';
import { cachePayload } from './core/cache.ts';
import { VIEW, isView } from './core/memory.ts';
import { splitChildTask } from './core/messages.ts';
import { allowSearch, SEARCH_DOC, VIEW_DOC } from './core/prompts.ts';
import { result, searchTool } from './core/tools.ts';
import { childView } from './child-view.ts';
import { shrinkToolImages } from './images.ts';
import { noteLimits } from './limits.ts';
import type { ChildMemory } from './memory-replica.ts';
import { THINKING, type ModelChoice } from './profiles.ts';
import { CONNECTED, delegation, machinesHint, NO_DELEGATION, NOT_CONNECTED, STEERABLE, SUBAGENT } from './prompts.ts';
import type { Settings } from './settings.ts';
import { expandSkills } from './skills.ts';
import { refreshFraction } from './transcript.ts';

const TITLE_DOC = 'Short label shown to the user, e.g. "Fix steering bug"';
const CWD_DOC = 'Project directory the subagent works in (~ allowed); its AGENTS.md files load from there. Defaults to your current directory.';
/** The spawn tools' tasks. What a task leaves out of model and thinking is the profile's subagent choice. */
export const taskSchema = (role: 'subagent' | 'computer') => Type.Object({ task: Type.String(), title: Type.Optional(Type.String({ description: TITLE_DOC })), cwd: Type.Optional(Type.String({ description: CWD_DOC })),
  model: Type.Optional(Type.String({ description: `Leave unset for the profile's ${role} model. Set only when the user asks for a model, as provider/id from models().` })),
  thinking: Type.Optional(Type.Unsafe<typeof THINKING[number]>({ type: 'string', enum: [...THINKING], description: `Leave unset for the profile's ${role} level. Set only when the user asks for one.` })) });
const TASKS = Type.Array(taskSchema('subagent'), { minItems: 1 });
export const SPAWN = Type.Object({ tasks: TASKS, adopt: Type.Optional(Type.Array(Type.String(), { minItems: 1,
  description: 'Give one new task ownership of these subagent IDs from your subtree. Their reports go to it instead of you. Needs room for another level. Already finished results are included.' })) });
export const HOME_SPAWN = Type.Object({ ...SPAWN.properties, machine: Type.Optional(Type.String({ minLength: 1,
  description: 'Remote machine for the whole batch. Each cwd is resolved there, defaulting to the worker directory.' })) });
/** Keep the prompt and spawn schema in sync without refreshing Pi's tool registry when only names change. */
export function registerSpawn(pi: ExtensionAPI, tool: Pick<ToolDefinition<typeof HOME_SPAWN>, 'label' | 'description' | 'execute'>) {
  let parameters = SPAWN;
  const register = () => pi.registerTool({ ...tool, name: 'spawn', parameters });
  register();
  return (machines: string[] | undefined, { subagentLevels, maxAgents }: Settings) => {
    const active = pi.getActiveTools();
    const next = machines?.length ? HOME_SPAWN : SPAWN;
    if (next !== parameters) {
      parameters = next;
      register();
      // Pi's registry refresh reactivates allowlisted tools, even ones we disabled for this turn.
      pi.setActiveTools(active);
    }
    // Main and connected windows both launch a level-1 root on the worker. It needs room for a child.
    return active.includes('spawn') ? machinesHint(machines, subagentLevels > 1 && maxAgents > 1) : '';
  };
}
export type Task = Static<typeof TASKS>[number];

/** The tool beside spawn that lists what a task's `model` may be. */
export const modelsTool = (list: (provider?: string) => string | Promise<string>) => ({ name: 'models', label: 'List models',
  description: 'The models a spawn task may name, as provider/id, with the profile\'s subagent default marked. provider narrows the list to one provider.',
  parameters: Type.Object({ provider: Type.Optional(Type.String()) }),
  execute: async (_id: string, args: { provider?: string }) => result(await list(args.provider)) });

// Subagents load the user's installed extensions, except any copy of OptChat itself: they get memory tools directly and must not open a profile.
const packageName = (path: string): string | undefined => {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (!existsSync(manifest)) continue;
    try {
      const data: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
      return data && typeof data === 'object' && 'name' in data && typeof data.name === 'string' ? data.name : undefined;
    } catch { return undefined; } // A broken manifest is not OptChat's and must not block every spawn.
  }
};
const isOptchat = (path: string) => packageName(path) === 'pi-optchat';

// Pi's CLI adds its built-in extensions (MCP, codemode, tool search) to its own session; SDK sessions such as
// subagents must add them. Pi versions that do not export a factory simply do not get that extension.
const BUILTINS: Record<string, string> = { mcp: 'createMcpExtension', codemode: 'createCodemodeExtension', 'tool-search': 'createToolSearchExtension' };
const PREFIX = 'builtin:';
/** The built-in extensions a session loaded: `--no-mcp`, `-builtin:<name>` settings and replacing extensions leave them out. */
export const loadedBuiltins = (pi: Pick<ExtensionAPI, 'getCommands' | 'getAllTools'>) => new Set([...pi.getCommands(), ...pi.getAllTools()]
  .map(item => item.sourceInfo?.path ?? '').filter(path => path.startsWith(PREFIX) && Object.hasOwn(BUILTINS, path.slice(PREFIX.length))).map(path => path.slice(PREFIX.length)));
/** Fresh built-in extensions for one session, as `builtin:<name>` resources, so the session's own settings still apply. */
export const builtinExtensions = (names: Iterable<string>): InlineExtension[] => [...new Set(names)].flatMap(name => {
  const create = Object.hasOwn(BUILTINS, name) ? (sdk as unknown as Record<string, unknown>)[BUILTINS[name]] : undefined;
  return typeof create === 'function' ? [{ name, factory: create(), replaceable: true, builtin: true }] : [];
});
/** Subagent transcripts are never summarized into the memory tree, so the mid-turn view refresh can't cover them; we rely on
 * Pi's built-in compaction instead, set to start at about the main agent's Turn refresh threshold: that share of the window on top of the
 * view in the task. If subagent quality drops after compaction, look into giving subagents their own summary tree (same refresh
 * as the main agent) or a hybrid: Pi compaction plus a zoomable summarized transcript. With the threshold off, Pi's default applies. */
export function subagentCompaction(contextWindow: number, fraction: number) {
  if (!(fraction > 0)) return { enabled: true };
  return { enabled: true, reserveTokens: Math.max(16_384, Math.round(contextWindow * (1 - fraction) - VIEW / 4)) };
}
/** Waits for `promise`, or until `signal` aborts. */
export async function abortable(promise: Promise<unknown>, signal?: AbortSignal) {
  let stop = () => {};
  const aborted = new Promise<void>(resolve => { stop = resolve; });
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try { await Promise.race([promise, aborted]); } finally { signal?.removeEventListener('abort', stop); }
}
/** Pi reads AGENTS.md/CLAUDE.md only at session start and /reload. Re-reading the files Pi loaded picks up edits each run and keeps
 * the session's own choices (`-nc`, its agent dir); a file that can't be read is skipped, as Pi does. A new file still needs /reload. */
export function refreshContextFiles(options: { contextFiles: Array<{ path: string; content: string }> }) {
  options.contextFiles = options.contextFiles.flatMap(({ path }) => { try { return [{ path, content: readFileSync(path, 'utf8') }]; } catch { return []; } });
}

export interface ChildSession {
  id: string; directory: string; depth: number; connected: boolean; signal?: AbortSignal;
  model: Model<Api>; thinking?: ModelChoice['thinking']; sessionManager: SessionManager;
}
export interface ChildContext extends ChildSession {
  memory: ChildMemory; registry: ModelRegistry; settings: () => Settings; tools: ToolDefinition[]; builtins: Iterable<string>;
  instructions: () => string; warn: (message: string) => void; limits?: string; now?: () => number;
  createSession?: typeof createAgentSession; cleanup: (session: AgentSession) => Promise<void>;
}

/** Both kinds of child get Pi's usual tools, project files, skills and extensions. */
export async function startChild(o: ChildContext, options: {
  setup: (pi: ExtensionAPI) => () => string | Promise<string>; customTools?: ToolDefinition[]; excludeTools: string[];
  autoResize?: boolean; ready?: (session: AgentSession) => Promise<void>;
}) {
  const { directory: cwd, model, sessionManager, connected } = o, { refreshAt, memorySearch } = o.settings();
  const agentDir = getAgentDir();
  const settings = SettingsManager.create(cwd, agentDir).getSettings();
  const settingsManager = SettingsManager.inMemory({ ...settings, cacheWarming: 'off',
    compaction: subagentCompaction(model.contextWindow, refreshFraction(refreshAt)) });
  if (options.autoResize !== undefined) settingsManager.setImageAutoResize(options.autoResize);
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noPromptTemplates: true,
    extensionsOverride: base => ({ ...base, extensions: base.extensions.filter(e => !isOptchat(e.resolvedPath)) }),
    extensionFactories: [...builtinExtensions(o.builtins), pi => {
      const provider = o.registry.getRegisteredProviderConfig(model.provider);
      if (provider) pi.registerProvider(model.provider, provider);
      const instructions = options.setup(pi);
      if (!connected) childView(pi, sessionManager, o.memory, o.now);
      pi.on('before_provider_request', (event, ctx) => ctx.model?.api === 'anthropic-messages' ? cachePayload(event.payload) : event.payload);
      pi.on('after_provider_response', event => { if (o.limits) noteLimits(o.limits, event.headers); });
      // Same multi-skill and mid-message `/skill:` expansion as the main session (for steered/resumed messages and connected windows).
      // Skip `source: 'extension'` (requeued steers, interrupt continuations, child reports, handoffs), which are already prepared.
      // On the first prompt, expand skills only in this child's task, not the memory view or sibling labels.
      pi.on('input', event => {
        if (event.source === 'extension') return { action: 'continue' };
        const onError = (path: string, error: unknown) => o.warn(`Could not read skill ${path}: ${String(error)}`);
        if (isView(event.text)) {
          const input = splitChildTask(event.text);
          if (!input) return { action: 'continue' };
          const expanded = expandSkills(input.task, pi.getCommands(), { onError, expandLeading: true });
          return expanded ? { action: 'transform', text: `${input.prefix}${expanded}` } : { action: 'continue' };
        }
        const expanded = expandSkills(event.text, pi.getCommands(), { onError });
        return expanded ? { action: 'transform', text: expanded } : { action: 'continue' };
      });
      pi.on('before_agent_start', async event => {
        event.systemPromptOptions.customPrompt = allowSearch(`${SUBAGENT}\n\n${VIEW_DOC}${memorySearch ? SEARCH_DOC : ''}`, memorySearch);
        event.systemPromptOptions.sections.instructions = [o.instructions(), await instructions(), STEERABLE, connected ? CONNECTED : NOT_CONNECTED].filter(Boolean).join('\n\n');
        refreshContextFiles(event.systemPromptOptions);
      });
    }],
  });
  await resourceLoader.reload();
  const { session } = await (o.createSession ?? createAgentSession)({ cwd, resourceLoader, settingsManager,
    model, thinkingLevel: o.thinking, sessionManager, excludeTools: options.excludeTools,
    customTools: [...o.tools, ...(memorySearch ? [searchTool(signal => o.memory.read(signal))] : []), ...(options.customTools ?? [])] });
  // The caller cannot track this session until its extensions are ready.
  try {
    await session.bindExtensions({});
    await options.ready?.(session);
    return session;
  } catch (error) { await o.cleanup(session); throw error; }
}

export function openSubagentSession(o: ChildContext, options: {
  choice: () => ModelChoice; machines: () => string[] | undefined;
  delegates: boolean; spawn: ToolDefinition<typeof SPAWN>; tell: ToolDefinition; models: ToolDefinition; peerOrWindow: ToolDefinition;
  computer: (pi: ExtensionAPI) => () => Promise<string>;
  waitForSibling: (signal?: AbortSignal) => Promise<void>;
}) {
  const { spawn, delegates } = options;
  return startChild(o, {
    setup(pi) {
      // SDK customTools override extension tools. Connected windows must be able to replace spawn.
      const syncSpawn = o.connected && delegates ? registerSpawn(pi, spawn) : undefined;
      const syncComputer = delegates ? options.computer(pi) : undefined;
      pi.on('before_provider_request', async (_event, ctx) => { await options.waitForSibling(ctx.signal); });
      pi.on('tool_result', shrinkToolImages);
      return async () => [syncSpawn?.(options.machines(), o.settings()), await syncComputer?.(), delegates ? delegation(o.settings().maxAgents, options.choice()) : NO_DELEGATION].filter(Boolean).join('\n\n');
    },
    customTools: [options.peerOrWindow, ...(delegates && !o.connected ? [spawn] : []), ...(delegates ? [options.tell, options.models] : [])],
    excludeTools: delegates ? [] : ['spawn', 'computer', 'tell', 'models'],
  });
}
