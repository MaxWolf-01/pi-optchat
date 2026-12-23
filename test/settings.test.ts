import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext, type Theme } from '@earendil-works/pi-coding-agent';
import type { Component } from '@earendil-works/pi-tui';
import optchat from '../src/index.ts';
import { Children } from '../src/agents.ts';
import { fakeDriver, probeDriver } from './fixtures/cua.ts';
import { alive, CUT_OFF } from '../src/runs.ts';
import { lockDesktop } from '../src/computer.ts';
import { runDigest } from '../src/remote/protocol.ts';
import { Memory } from '../src/memory.ts';
import { applyConfig, createProfile, defaults, loadConfig, profilePath, saveConfig, type ProfileConfig } from '../src/profiles.ts';
import { DEFAULT_SETTINGS } from '../src/settings.ts';
import { settingsPage } from '../src/settings-page.ts';
import { updateConfig } from '../src/files.ts';
import { COMPACT, SEARCH_DOC } from '../src/core/prompts.ts';
import { REPORT_TYPE, textContent } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), 'optchat-agent-'));
const model = { provider: 'fixture', model: 'fixture', thinking: 'off' } as const;
const plain = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 10)); }
}
/** A provider whose first reply to a `hold …` task waits until the test releases it or the agent stops. */
async function fixture(dir: string, reply: (context: Context) => string = () => 'done') {
  const releases = new Map<string, () => void>();
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(m, context, options) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: reply(context) }], api: m.api, provider: m.provider, model: m.id,
        timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      const task = textContent(context.messages.find(x => x.role === 'user')?.content).split('Your task:\n').at(-1) ?? '';
      void (async () => {
        if (task.startsWith('hold') && context.messages.filter(x => x.role === 'user').length === 1) await new Promise<void>(resolve => { releases.set(task, resolve); options?.signal?.addEventListener('abort', () => resolve(), { once: true }); });
        stream.push({ type: 'done', reason: 'stop', message }); stream.end();
      })();
      return stream;
    },
  });
  return { runtime, releases };
}
async function children(dir: string, settings?: () => Partial<ProfileConfig>) {
  const { runtime, releases } = await fixture(dir);
  const memory = new Memory(join(dir, 'memory'), async input => input.source.slice(0, 100), () => {});
  const made = new Children(memory, new ModelRegistry(runtime), () => model, () => '', async () => {}, () => {}, dir,
    { settings, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  return { children: made, releases, close: async () => { for (const release of releases.values()) release(); await made.close(); await memory.close(); } };
}

test('computer use follows the host across unrelated writes until the profile makes an explicit choice', async () => {
  const home = mkdtempSync(join(tmpdir(), 'optchat-host-')), dir = profilePath('demo', home);
  const previous = process.env.OPTCHAT_COMPUTER_USE_DEFAULT;
  try {
    process.env.OPTCHAT_COMPUTER_USE_DEFAULT = '1';
    createProfile('demo', home);
    const config = loadConfig(dir);
    assert.equal(DEFAULT_SETTINGS.computerUse, true);
    assert.equal(defaults.computerUse, true);
    assert.equal(config.computerUse, true);
    assert.equal(config.computerLocal, true);
    applyConfig(dir, config, { main: model });
    await updateConfig(dir, { computerLocal: false });
    delete process.env.OPTCHAT_COMPUTER_USE_DEFAULT;
    assert.equal(defaults.computerUse, false);
    assert.equal(loadConfig(dir).computerUse, false);
    assert.equal(loadConfig(dir).computerLocal, false);
    process.env.OPTCHAT_COMPUTER_USE_DEFAULT = 'true';
    assert.equal(loadConfig(dir).computerUse, true);
    await updateConfig(dir, { computerUse: false });
    assert.equal(loadConfig(dir).computerUse, false);
    applyConfig(dir, loadConfig(dir), { computerUse: true });
    process.env.OPTCHAT_COMPUTER_USE_DEFAULT = '0';
    assert.equal(loadConfig(dir).computerUse, true);
  } finally {
    if (previous === undefined) delete process.env.OPTCHAT_COMPUTER_USE_DEFAULT;
    else process.env.OPTCHAT_COMPUTER_USE_DEFAULT = previous;
    removeDir(home);
  }
});

test('a config.json from before settings existed loads with the defaults, and settings round-trip', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-config-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ compactor: defaults.compactor, subagent: defaults.subagent }));
    assert.deepEqual(loadConfig(dir), { ...defaults, subagentLevels: 3, maxAgents: 8, previousExchange: true, previousExchangeKB: 16, memorySearch: false, summaryAcceptBytes: 640 });
    assert.equal(loadConfig(dir).computerUse, false);
    assert.equal(loadConfig(dir).computerPermissionMode, undefined);
    assert.equal(loadConfig(dir).computer, undefined);
    const changed = { ...loadConfig(dir), computerUse: true, computer: model, computerPermissionMode: 'bounded' as const, subagentLevels: 1, maxAgents: 12, previousExchange: false, previousExchangeKB: 4, memorySearch: true, summaryAcceptBytes: 512 };
    saveConfig(dir, changed);
    assert.deepEqual(loadConfig(dir), changed);
    const cleared = await updateConfig(dir, { computer: null, computerPermissionMode: null });
    assert.equal(cleared.computerPermissionMode, undefined);
    assert.equal(loadConfig(dir).computerPermissionMode, undefined);
    assert.equal(cleared.computer, undefined);
    assert.equal(loadConfig(dir).computer, undefined);
    for (const [key, value] of [['subagentLevels', 0], ['maxAgents', -1], ['previousExchangeKB', 1.5], ['subagentLevels', '3'], ['previousExchange', 'yes'], ['summaryAcceptBytes', 511], ['maxAgents', null], ['jobs', 0], ['jobs', 65], ['computerUse', 1], ['computer', 'model'], ['computerPermissionMode', 'other']] as const) {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...changed, [key]: value }));
      assert.throws(() => loadConfig(dir), /Invalid profile config/, `${key}: ${value}`);
    }
  } finally { removeDir(dir); }
});

test('a config.json from when Summaries at once was importJobs keeps its value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-config-'));
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ compactor: defaults.compactor, subagent: defaults.subagent, importJobs: 3 }));
    assert.equal(loadConfig(dir).jobs, 3);
  } finally { removeDir(dir); }
});

test('with one subagent level, a child gets no spawn or tell, nor search by default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-levels-'));
  const { children: c, releases, close } = await children(dir, () => ({ subagentLevels: 1 }));
  try {
    const [child] = await c.spawn([{ task: 'hold child' }], dir);
    await until(() => releases.size === 1);
    const tools = c.live(child)?.session.getActiveToolNames() ?? [];
    assert.ok(tools.includes('zoom') && !tools.includes('spawn') && !tools.includes('tell') && !tools.includes('search'));
    await assert.rejects(c.spawn([{ task: 'nested' }], dir, undefined, child), /allows 1 level of subagents/);
  } finally { await close(); removeDir(dir); }
});

test('with Memory search on, a subagent gets the search tool and its prompt line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-search-child-'));
  const { children: c, releases, close } = await children(dir, () => ({ memorySearch: true }));
  try {
    const [child] = await c.spawn([{ task: 'hold child' }], dir);
    await until(() => releases.size === 1);
    const session = c.live(child)!.session;
    assert.ok(session.getActiveToolNames().includes('search'));
    assert.ok(session.systemPrompt.includes(SEARCH_DOC.trim()));
    assert.match(session.systemPrompt, /zoom and search are your only\s+allowed mechanisms/);
  } finally { await close(); removeDir(dir); }
});

test('subagent levels and max active agents come from the profile, read at each spawn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-limits-'));
  const settings = { subagentLevels: 2, maxAgents: 3 };
  const { children: c, releases, close } = await children(dir, () => settings);
  try {
    const [child] = await c.spawn([{ task: 'hold child' }], dir);
    assert.ok(c.live(child)?.session.getActiveToolNames().includes('spawn'));
    const [grandchild] = await c.spawn([{ task: 'hold grandchild' }], dir, undefined, child);
    assert.ok(!c.live(grandchild)?.session.getActiveToolNames().includes('spawn'), 'the last level cannot delegate');
    await assert.rejects(c.spawn([{ task: 'hold too deep' }], dir, undefined, grandchild), /allows 2 levels/);
    await assert.rejects(c.spawn([{ task: 'hold a' }, { task: 'hold b' }], dir), /at most 3 active agents/);
    settings.maxAgents = 4;
    await c.spawn([{ task: 'hold a' }, { task: 'hold b' }], dir);
    assert.equal(c.ids.length, 4);
    await until(() => releases.size === 4);
  } finally { await close(); removeDir(dir); }
});

test('a raised max active agents also applies to a subagent that was already running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-raised-'));
  let go!: () => void;
  const raised = new Promise<void>(resolve => { go = resolve; });
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(m, context) {
      const stream = createAssistantMessageEventStream();
      const delegating = textContent(context.messages.find(x => x.role === 'user')?.content).endsWith('delegate') && !context.messages.some(x => x.role === 'toolResult');
      const message: AssistantMessage = { role: 'assistant', api: m.api, provider: m.provider, model: m.id, timestamp: Date.now(), usage: emptyUsage(),
        stopReason: delegating ? 'toolUse' : 'stop',
        content: delegating ? [{ type: 'toolCall', id: 'spawn-1', name: 'spawn', arguments: { tasks: [{ task: 'g1' }, { task: 'g2' }, { task: 'g3' }] } }] : [{ type: 'text', text: 'done' }] };
      void (async () => {
        if (delegating) await raised;
        stream.push({ type: 'done', reason: delegating ? 'toolUse' : 'stop', message }); stream.end();
      })();
      return stream;
    },
  });
  const settings = { subagentLevels: 2, maxAgents: 2 };
  const memory = new Memory(join(dir, 'memory'), async input => input.source.slice(0, 100), () => {});
  const c = new Children(memory, new ModelRegistry(runtime), () => model, () => '', async () => {}, () => {}, dir,
    { settings: () => settings, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  try {
    const [child] = await c.spawn([{ task: 'delegate' }], dir);
    settings.maxAgents = 4;
    go();
    await until(() => !c.active);
    assert.equal([...c.history.records.values()].filter(r => r.parentId === child).length, 3, 'the child started a batch of 3, allowed by the new limit');
  } finally { await c.close(); await memory.close(); removeDir(dir); }
});

test('the previous exchange can be turned off, and its size limit is the profile\'s', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-previous-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const turns: Context[] = [];
  const { runtime } = await fixture(dir, context => {
    if (context.messages.some(m => m.role === 'system' && m.content === COMPACT)) return 'summary';
    turns.push(structuredClone(context));
    const asked = textContent(context.messages.at(-1)?.content).split('</chat>').at(-1)?.trim() ?? '';
    return asked === 'Long answer please.' ? 'x'.repeat(3000) : `Answer to: ${asked}`;
  });
  const profile = profilePath('fixture');
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  const open = async (config: Partial<ProfileConfig>) => {
    saveConfig(profile, { ...loadConfig(profile), compactor: model, ...config });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] })).session;
    await session.bindExtensions({});
    return session;
  };
  const close = async () => { await session?.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session?.dispose(); session = undefined; };
  const messages = (turn: Context) => turn.messages.filter(m => m.role !== 'system').map(m => m.role);
  const continuity = (turn: Context) => JSON.stringify(turn.messages.find(m => m.role === 'system')).includes('immediately preceding completed exchange');
  try {
    createProfile('fixture');
    let s = await open({ previousExchange: false });
    await s.prompt('First.'); await s.prompt('Why?');
    assert.deepEqual(messages(turns.at(-1)!), ['user'], 'off: the follow-up sees the memory view only');
    assert.ok(!continuity(turns.at(-1)!), 'off: the prompt does not mention a replayed exchange');
    await close();
    s = await open({ previousExchange: true, previousExchangeKB: 2 });
    await s.prompt('Short answer please.'); await s.prompt('Why?');
    assert.deepEqual(messages(turns.at(-1)!), ['user', 'assistant', 'user']);
    assert.ok(continuity(turns.at(-1)!));
    await s.prompt('Long answer please.'); await s.prompt('Why?');
    assert.deepEqual(messages(turns.at(-1)!), ['user'], 'a 3 KB exchange is over a 2 KB limit');
  } finally {
    await close();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('the settings page saves a valid number and explains an invalid one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-page-'));
  try {
    const config: ProfileConfig = { ...defaults, compactor: { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low' } };
    saveConfig(dir, config);
    const page = settingsPage(plain, { profile: 'demo', config, models: [{ name: 'anthropic/claude-sonnet-5-5', thinking: ['low', 'medium'] }], dir }, () => {});
    const type = (...keys: string[]) => { for (const key of keys) page.handleInput(key); };
    assert.match(page.render(100).join('\n'), /Subagent levels\s+3  default\n/);
    assert.match(page.render(100).join('\n'), /claude-haiku-4-5 · low  default claude-sonnet-5-5 · medium/, 'a changed model shows its default too');
    type('\x1b[B', '\x1b[B', '\r'); // down to Subagent levels, open it
    type('0', '\r');
    assert.match(page.render(100).join('\n'), /must be a whole number of 1 or more/);
    type('\x7f', 'x', '\r');
    assert.match(page.render(100).join('\n'), /must be a whole number of 1 or more/);
    type('\x7f', '1', '\r');
    assert.equal(config.subagentLevels, 1);
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).subagentLevels, 1);
    assert.match(page.render(100).join('\n'), /Subagent levels\s+1  default 3[\s\S]*Saved subagent levels 1/);
  } finally { removeDir(dir); }
});

test('turning Previous exchange off also reaches a turn that a subagent report starts while idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-report-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const systems: string[] = [];
  const { runtime } = await fixture(dir, context => {
    if (context.messages.some(m => m.role === 'system' && m.content === COMPACT)) return 'summary';
    systems.push(JSON.stringify(context.messages.find(m => m.role === 'system')));
    return 'ok';
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    saveConfig(profilePath('fixture'), { ...loadConfig(profilePath('fixture')), compactor: model });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] })).session;
    // The settings page, driven by keys: down past Group subagent reports to Previous exchange, toggle it, close.
    const custom = (async (factory: (tui: unknown, theme: Theme, keys: unknown, done: (result: undefined) => void) => Component) => {
      let closed = false;
      const page = factory({ requestRender: () => {} }, plain, {}, () => { closed = true; });
      for (const key of ['\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', ' ', '\x1b']) page.handleInput?.(key);
      assert.ok(closed);
    }) as unknown as ExtensionUIContext['custom'];
    await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), custom }, mode: 'tui' });
    const said = 'immediately preceding completed exchange';
    await session.prompt('Hello.');
    assert.ok(systems.at(-1)!.includes(said));
    await session.prompt('/optchat settings');
    assert.equal(loadConfig(profilePath('fixture')).previousExchange, false);
    await session.sendCustomMessage({ customType: REPORT_TYPE, content: '[8964a512] Done.', display: true }, { triggerTurn: true, deliverAs: 'steer' });
    await session.agent.waitForIdle();
    assert.equal(systems.length, 2);
    assert.ok(!systems.at(-1)!.includes(said), 'the report turn is built without the replay sentence');
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('Memory search turned on and off in /optchat settings adds and removes the tool and its prompt lines, also for a report turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-search-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const turns: Context[] = [];
  const { runtime } = await fixture(dir, context => {
    if (context.messages.some(m => m.role === 'system' && m.content === COMPACT)) return 'summary';
    turns.push(context);
    return 'ok';
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    saveConfig(profilePath('fixture'), { ...loadConfig(profilePath('fixture')), compactor: model });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom', 'search'] })).session;
    // The settings page, driven by keys: down to Memory search, toggle it, close.
    const custom = (async (factory: (tui: unknown, theme: Theme, keys: unknown, done: (result: undefined) => void) => Component) => {
      const page = factory({ requestRender: () => {} }, plain, {}, () => {});
      for (const key of ['\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', '\x1b[B', ' ', '\x1b']) page.handleInput?.(key);
    }) as unknown as ExtensionUIContext['custom'];
    await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), custom }, mode: 'tui' });
    // Pi declares the tools on the leading system message, next to the prompt.
    const search = ({ messages }: Context) => {
      const prompt = getCurrentSystemPrompt(messages);
      return [getCurrentTools(messages).some(t => t.name === 'search'), prompt.includes('search(text)'), prompt.includes('zoom and search are')];
    };
    await session.prompt('Hello.');
    assert.deepEqual(search(turns.at(-1)!), [false, false, false], 'off by default');
    await session.prompt('/optchat settings');
    assert.equal(loadConfig(profilePath('fixture')).memorySearch, true);
    // A report turn started while idle gets the change too.
    await session.sendCustomMessage({ customType: REPORT_TYPE, content: '[8964a512] Done.', display: true }, { triggerTurn: true, deliverAs: 'steer' });
    await session.agent.waitForIdle();
    assert.deepEqual(search(turns.at(-1)!), [true, true, true]);
    await session.prompt('/optchat settings');
    await session.prompt('Again.');
    assert.deepEqual(search(turns.at(-1)!), [false, false, false]);
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('the thinking step offers only levels the model takes, so Sonnet 5.5 has no "off" that would run at high effort', () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-page-'));
  try {
    const config: ProfileConfig = { ...defaults };
    saveConfig(dir, config);
    const page = settingsPage(plain, { profile: 'demo', config, dir,
      models: [{ name: 'anthropic/claude-sonnet-5-5', thinking: ['low', 'medium', 'high'] }] }, () => {});
    page.handleInput('\r'); // open Compactor model
    page.handleInput('\r'); // pick the only model
    const step = page.render(100).join('\n');
    assert.match(step, /Thinking level[\s\S]*low[\s\S]*high/);
    assert.doesNotMatch(step, /^\W*(off|minimal)\s*$/m);
    page.handleInput('\x1b[A'); page.handleInput('\r'); // up from the current "medium" to "low"
    assert.deepEqual(config.compactor, { provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: 'low' });
  } finally { removeDir(dir); }
});

test('/optchat model and /optchat agents model pick from a searchable list that scrolls, so the last model is reachable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-picker-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const { runtime } = await fixture(dir);
  const ids = Array.from({ length: 30 }, (_, i) => `model-${String(i).padStart(2, '0')}`);
  runtime.registerProvider('many', { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: ids.map(id => ({ id, name: id, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 })) });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    saveConfig(profilePath('fixture'), { ...loadConfig(profilePath('fixture')), compactor: model });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] })).session;
    const screens: string[] = [];
    const custom = (async (factory: (tui: unknown, theme: Theme, keys: unknown, done: (result: unknown) => void) => Component) => {
      let result: unknown;
      const picker = factory({ requestRender: () => {} }, plain, {}, value => { result = value; });
      screens.push(picker.render(100).join('\n'));
      for (const key of ['2', '9']) picker.handleInput?.(key);
      screens.push(picker.render(100).join('\n'));
      for (const key of ['\r', '\r']) picker.handleInput?.(key); // the model, then its only thinking level
      return result;
    }) as unknown as ExtensionUIContext['custom'];
    await session.bindExtensions({ uiContext: { ...session.extensionRunner.getUIContext(), custom }, mode: 'tui' });
    await session.prompt('/optchat model');
    const [full, filtered] = screens;
    assert.match(full, /fixture\/fixture\s+current/, 'the current model is marked');
    assert.ok(!full.includes('many/model-29') && full.split('\n').filter(line => line.includes('many/')).length <= 10, 'the list scrolls instead of growing past the screen');
    assert.ok(filtered.includes('many/model-29'));
    assert.deepEqual(loadConfig(profilePath('fixture')).compactor, { provider: 'many', model: 'model-29', thinking: 'off' });
    await session.prompt('/optchat agents model');
    assert.deepEqual(loadConfig(profilePath('fixture')).subagent, { provider: 'many', model: 'model-29', thinking: 'off' });
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('another app changes settings through the Pi that owns the profile: it applies to the next turn and is saved, and a model must be one Pi offers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-configure-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  const turns: Context[] = [];
  const { runtime } = await fixture(dir, context => {
    if (context.messages.some(m => m.role === 'system' && m.content === COMPACT)) return 'summary';
    turns.push(context);
    return 'ok';
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const profile = profilePath('fixture');
    saveConfig(profile, { ...loadConfig(profile), compactor: model });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom', 'search'] })).session;
    await session.bindExtensions({ uiContext: session.extensionRunner.getUIContext(), mode: 'tui' });
    const searching = () => { const system = turns.at(-1)?.messages[0]; return system?.role === 'system' && !!system.toolsAdded?.some(t => t.name === 'search'); };
    await session.prompt('Hello.');
    assert.equal(searching(), false);

    const config = await updateConfig(profile, { memorySearch: true, maxAgents: 3, subagent: model, computer: model });
    assert.deepEqual([config.memorySearch, config.maxAgents, config.subagent], [true, 3, model]);
    assert.deepEqual(loadConfig(profile), config);
    assert.deepEqual(config.computer, model);
    assert.equal((await updateConfig(profile, { computer: null })).computer, undefined);
    await session.prompt('Again.');
    assert.equal(searching(), true, 'the owner applied it to its live config');

    const before = readFileSync(join(profile, 'config.json'), 'utf8');
    await assert.rejects(updateConfig(profile, { subagent: { ...model, thinking: 'high' } }), /fixture\/fixture with thinking high is not offered by this Pi/);
    await assert.rejects(updateConfig(profile, { subagent: { provider: 'other', model: 'x', thinking: 'off' } }), /not offered by this Pi/);
    assert.equal(readFileSync(join(profile, 'config.json'), 'utf8'), before);
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('a desktop task gets Cua and the project tools, but no delegation, including on resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-computer-'));
  const project = join(dir, 'project');
  mkdirSync(join(project, '.pi', 'skills', 'desktop-demo'), { recursive: true });
  writeFileSync(join(project, '.pi', 'skills', 'desktop-demo', 'SKILL.md'), '---\nname: desktop-demo\ndescription: Desktop workflow.\n---\nBody');
  writeFileSync(join(project, 'AGENTS.md'), 'PROJECT_INSTRUCTIONS');
  mkdirSync(join(project, '.pi', 'extensions'));
  writeFileSync(join(project, '.pi', 'extensions', 'extra.js'), `export default pi => pi.registerTool({ name: 'extra', label: 'Extra', description: 'Extra', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }) });`);
  fakeDriver(project);
  const calls: Context[] = [], reports: string[] = [];
  const { runtime, releases } = await fixture(dir, ctx => { calls.push(ctx); return 'verified'; });
  const memory = new Memory(join(dir, 'memory'), async input => input.source.slice(0, 100), () => {});
  const settings = { computerUse: true, computer: model, memorySearch: true };
  let mcp = false;
  const open = () => new Children(memory, new ModelRegistry(runtime), () => defaults.subagent, () => '', async text => { reports.push(text); }, () => {}, dir, {
    allowComputer: true, settings: () => settings, builtins: () => mcp ? ['mcp', 'codemode'] : ['codemode'], probeComputer: probeDriver,
    createSession: options => createAgentSession({ ...options, modelRuntime: runtime }),
  });
  let children = open();
  try {
    await assert.rejects(children.computer({ task: 'disabled' }, dir), /--no-mcp/);
    mcp = true;
    const id = await children.computer({ task: 'hold desktop', cwd: 'project' }, dir);
    await until(() => releases.has('hold desktop'));
    const session = children.live(id)!.session;
    assert.equal(session.agent.toolExecution, 'sequential');
    assert.equal(session.settingsManager.getImageAutoResize(), false);
    await assert.rejects(children.start([{ task: 'adopt' }], dir, undefined, undefined, [id]), /Cannot adopt computer/);
    await assert.rejects(children.computer({ task: 'second' }, dir), new RegExp(id));
    releases.get('hold desktop')!();
    await until(() => !children.active);
    assert.match(reports[0], /verified/);
    await children.close();
    children = open();
    const run = children.history.records.get(id)!;
    assert.equal(run.computer, true);
    assert.equal(run.cwd, project);
    assert.notEqual(runDigest(run), runDigest({ ...run, computer: false }));
    settings.computerUse = false;
    await assert.rejects(children.tell(id, 'more'), /disabled/);
    settings.computerUse = true;
    mcp = false;
    await assert.rejects(children.tell(id, 'more'), /--no-mcp/);
    mcp = true;
    await children.tell(id, 'more');
    await until(() => !children.active);
    assert.equal(calls.length, 2);
    for (const { messages } of calls) {
      const tools = getCurrentTools(messages).map(tool => tool.name);
      for (const name of ['date', 'zoom', 'search', 'tell_parent', 'bash', 'read', 'edit', 'write', 'extra', 'mcp__optchat_cua__apps', 'mcp__optchat_cua__browser', 'mcp__optchat_cua__computer']) {
        assert.ok(tools.includes(name), `missing ${name}: ${tools}`);
      }
      for (const name of ['spawn', 'computer', 'tell', 'models', 'peers', 'mcp__optchat_cua__recording']) assert.ok(!tools.includes(name), `unexpected ${name}`);
      const prompt = getCurrentSystemPrompt(messages);
      assert.match(prompt, /PROJECT_INSTRUCTIONS/);
      assert.match(prompt, /desktop-demo/);
      assert.match(prompt, /isolated Chrome/);
    }
    assert.equal(reports.length, 2);
    const stopped = await children.computer({ task: 'hold until stop' }, project);
    await until(() => releases.has('hold until stop'));
    await children.interrupt(stopped);
    await until(() => children.live(stopped)?.info.state === 'paused');
    await assert.rejects(children.computer({ task: 'second' }, dir), new RegExp(`tell ${stopped} or stop`));
    settings.computerUse = false;
    await assert.rejects(children.tell(stopped, 'wake'), /disabled/);
    assert.equal(children.live(stopped)?.info.state, 'paused');
    await children.stop(stopped);
    await until(() => !children.active);
    await (await lockDesktop('other', 'another'))();
    settings.computerUse = true;
    const cut = await children.computer({ task: 'hold during restart' }, project);
    await until(() => releases.has('hold during restart'));
    await children.close();
    children = open();
    assert.equal(children.history.records.get(cut)?.report, CUT_OFF);
    await children.resumeCutOff();
    assert.match(reports.at(-1)!, new RegExp(`Desktop task ${cut} was cut off. Use tell to resume it explicitly.`));
    assert.equal(children.live(cut), undefined);
    assert.equal(children.history.records.get(cut)?.state, 'interrupted');
  } finally { for (const release of releases.values()) release(); await children.close(); await memory.close(); removeDir(dir); }
});

for (const reason of ['abort', 'timeout', 'shutdown']) test(`MCP startup ${reason} closes the process and releases the desktop`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-mcp-'));
  fakeDriver(dir, { stall: true });
  const { runtime } = await fixture(dir);
  const memory = new Memory(join(dir, 'memory'), async input => input.source.slice(0, 100), () => {});
  const children = new Children(memory, new ModelRegistry(runtime), () => model, () => '', async () => {}, assert.fail, dir, {
    allowComputer: true, settings: () => ({ computerUse: true }), builtins: () => ['mcp'], probeComputer: probeDriver,
    createSession: options => createAgentSession({ ...options, modelRuntime: runtime }),
  });
  const controller = new AbortController();
  try {
    const rejected = assert.rejects(children.computer({ task: 'never starts' }, dir, controller.signal), reason === 'timeout' ? /did not register/ : /aborted/i);
    await until(() => existsSync(join(dir, 'pid')));
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    if (reason === 'abort') controller.abort();
    if (reason === 'shutdown') await children.close();
    await rejected;
    await until(() => !alive(pid));
    await (await lockDesktop('other', 'another'))();
  } finally { controller.abort(); await children.close(); await memory.close(); removeDir(dir); }
});
