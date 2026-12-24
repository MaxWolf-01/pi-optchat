import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

interface Asked { model: string; line?: string; messages: unknown[] }
/** A Pi session on a profile with fork summaries on. The main models are `claude`, whose requests a fork can continue, and `gpt`,
 * whose can't; `compactor` is the compactor's. `asked` holds each request in order, with the message a summary's is for. */
async function withForks(contextWindow: number, refreshAt: string, reply: (turn: number) => AssistantMessage['content'],
  body: (fixture: { asked: Asked[]; prompt: (text: string, model?: 'claude' | 'gpt') => Promise<void> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-fork-session-'));
  const before = { OPTCHAT_HOME: process.env.OPTCHAT_HOME, OPTCHAT_REFRESH_AT: process.env.OPTCHAT_REFRESH_AT };
  Object.assign(process.env, { OPTCHAT_HOME: dir, OPTCHAT_REFRESH_AT: refreshAt });
  const asked: Asked[] = [];
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined, turns = 0;
  try {
    createProfile('fixture');
    saveConfig(profilePath('fixture'), { ...loadConfig(profilePath('fixture')), forkSummaries: true, compactor: { provider: 'openai-like', model: 'compactor', thinking: 'off' } });
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
    const provide = (name: string, api: 'anthropic-messages' | 'openai-completions', ids: string[]) => runtime.registerProvider(name, { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api,
      models: ids.map(id => ({ id, name: id, reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens: 1000 })),
      streamSimple(model, context, options) {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          // The request as the provider would get it, whose hooks OptChat takes the turn from and a fork puts its own in.
          const request = { messages: context.messages.flatMap(m => m.role === 'system' ? [] : [{ role: m.role === 'assistant' ? 'assistant' : 'user', content: [{ type: 'text', text: textContent(m.content) || '-' }] }]) };
          const { messages } = await options?.onPayload?.(request, model) as typeof request | undefined ?? request;
          const line = /Compaction: compress message (\d+)/.exec(JSON.stringify(messages.slice(-2)))?.[1];
          asked.push({ model: model.id, line, messages: structuredClone(messages) });
          const content = line === undefined ? reply(++turns) : [{ type: 'text' as const, text: 'Summary.' }], reason = content.some(c => c.type === 'toolCall') ? 'toolUse' : 'stop';
          stream.push({ type: 'done', reason, message: { role: 'assistant', content, stopReason: reason, timestamp: 1, api: model.api, provider: model.provider, model: model.id, usage: emptyUsage() } });
          stream.end();
        })();
        return stream;
      } });
    provide('anthropic-like', 'anthropic-messages', ['claude']);
    provide('openai-like', 'openai-completions', ['gpt', 'compactor']);
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('anthropic-like', 'claude'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] })).session;
    const open = session;
    await open.bindExtensions({});
    await body({ asked, prompt: async (text, model = 'claude') => {
      await open.setModel(runtime.getModel(model === 'claude' ? 'anthropic-like' : 'openai-like', model)!);
      await open.prompt(text);
    } });
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    removeDir(dir);
  }
}
const long = (text: string) => `${text} ${'Context for the task. '.repeat(38)}`;
const named = (asked: Asked[]) => asked.map(({ model, line }) => line === undefined ? `${model} turn` : `${model} line ${line}`);

test('a turn that moves into memory midway is summarized by forks of its last request, without waiting for its end', async () => {
  // A 1,000-token window at 100%: 4,000 characters, about four of the zooms below plus the task.
  await withForks(1000, '1', turn => turn <= 4 ? [{ type: 'toolCall', id: `zoom-${turn}`, name: 'zoom', arguments: { id: 0, n: 1 } }] : [{ type: 'text', text: 'Done.' }], async ({ asked, prompt }) => {
    await prompt(long('Zoom message 0 four times, then answer.'));
    const turn = 'claude turn', order = named(asked);
    // The task and the zooms' results are over the size kept word for word; the tool calls are not.
    assert.deepEqual([...order.slice(0, 4), ...order.slice(4, -1).toSorted(), order.at(-1)],
      [turn, turn, turn, turn, ...[0, 2, 4, 6, 8].map(i => `claude line ${i}`), turn]);
    const last = asked[3].messages;
    for (const { messages } of asked.slice(4, -1)) assert.deepEqual(messages.slice(0, last.length), last);
  });
});

test('after a switch to a main model no fork can continue, the compactor writes the lines', async () => {
  await withForks(100_000, '0', () => [{ type: 'text', text: 'Done.' }], async ({ asked, prompt }) => {
    await prompt(long('First question.'));
    await prompt(long('Second question.'), 'gpt');
    await prompt('Third.', 'gpt'); // Waits for the second question's line.
    assert.deepEqual(named(asked), ['claude turn', 'claude line 0', 'gpt turn', 'compactor line 2', 'gpt turn']);
  });
});
