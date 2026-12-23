import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, getCurrentSystemPrompt, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { buildContext, refreshFraction, textContent } from '../src/transcript.ts';
import { messageChars, refreshBudget, refreshedRun, refreshPoint } from '../src/core/messages.ts';
import { parsePercent } from '../src/settings-page.ts';
import { invalid } from '../src/settings.ts';
import { subagentCompaction } from '../src/child-session.ts';
import { COMPACT, TURN_REFRESHED } from '../src/core/prompts.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

const reply = (content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage => ({
  role: 'assistant', content, timestamp: 2, stopReason, api: 'openai-completions', provider: 'fixture', model: 'fixture', usage: emptyUsage(),
});

test('with the refresh off the request is the one sent before mid-turn refresh existed', () => {
  assert.equal(refreshBudget(200_000, Number(undefined)), undefined);
  assert.equal(refreshBudget(200_000, 0), undefined);
  assert.equal(refreshBudget(200_000, 0.25), 200_000);
  const run: AgentMessage[] = [{ role: 'user', content: 'task', timestamp: 1 }, reply([{ type: 'toolCall', id: 't', name: 'date', arguments: { id: 0 } }], 'toolUse'),
    { role: 'toolResult', toolCallId: 't', toolName: 'date', content: [{ type: 'text', text: 'Fri' }], isError: false, timestamp: 3 }];
  assert.deepEqual(buildContext([], refreshedRun(run, 0, TURN_REFRESHED), '<chat>\n</chat>', 'p'), buildContext([], run, '<chat>\n</chat>', 'p'));
});

test('a refresh keeps every message the turn started with: a handoff and the window start Pi gave with it', () => {
  const step = (id: string): AgentMessage[] => [reply([{ type: 'toolCall', id, name: 'date', arguments: { id: 0 } }], 'toolUse'),
    { role: 'toolResult', toolCallId: id, toolName: 'date', content: [{ type: 'text', text: 'Fri' }], isError: false, timestamp: 3 }];
  const run: AgentMessage[] = [{ role: 'user', content: '[a] User started', timestamp: 1 }, { role: 'user', content: '[a] Handoff', timestamp: 1 }, ...step('x'), ...step('y')];
  assert.deepEqual(refreshedRun(run, 4, 'note').map(m => textContent('content' in m ? m.content : '')), ['[a] User started', '[a] Handoff\n\n\nnote', '', 'Fri']);
});

test('the threshold is typed as 30, 30% or 0.3, OPTCHAT_REFRESH_AT overrides it, and 0 turns it off', () => {
  assert.deepEqual(['30', '30%', '0.3', '8', '0', 'abc'].map(parsePercent), [0.3, 0.3, 0.3, 0.08, 0, NaN]);
  assert.match(invalid('refreshAt', 0.95) ?? '', /from 0% to 90%/);
  assert.equal(refreshFraction(0.3, undefined), 0.3);
  assert.equal(refreshFraction(0.3, '0.08'), 0.08);
  assert.equal(refreshBudget(200_000, refreshFraction(0.3, '0')), undefined);
});

test('a last step too big to keep under half the budget waits for a smaller one instead of refreshing every call', () => {
  const step = (id: string, text: string): AgentMessage[] => [reply([{ type: 'toolCall', id, name: 'read', arguments: {} }], 'toolUse'),
    { role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text }], isError: false, timestamp: 3 }];
  const run: AgentMessage[] = [{ role: 'user', content: 'task', timestamp: 1 }, ...step('a', 'x'.repeat(600)), ...step('b', 'x'.repeat(600))];
  assert.equal(refreshPoint(run, 0, 1000), undefined);
  assert.equal(refreshPoint([...run, ...step('c', 'small')], 0, 1000)?.cut, 5);
  assert.equal(messageChars({ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', data: '', mimeType: 'image/png' }], timestamp: 1 }), 4_802, 'images count as Pi estimates them');
});

test('subagents use Pi compaction at about the refresh threshold on top of the view, or Pi\'s default when it is off', () => {
  assert.deepEqual(subagentCompaction(200_000, 0.3), { enabled: true, reserveTokens: 108_000 });
  assert.deepEqual(subagentCompaction(200_000, 0), { enabled: true });
});

test('a turn past its threshold is sent as the refreshed view, its task verbatim and only its last tool call, and memory logs every step once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-refresh-'));
  const oldHome = process.env.OPTCHAT_HOME, oldBudget = process.env.OPTCHAT_REFRESH_AT;
  process.env.OPTCHAT_HOME = dir;
  // A 1,000-token window at 100%: 4,000 characters, about four of the zooms below plus the task.
  process.env.OPTCHAT_REFRESH_AT = '1';
  const task = `Zoom message 0 eight times, then answer. ${'Context for the task. '.repeat(38)}`;
  const captured: Context[] = [];
  const prompts: string[] = [];
  let requests = 0;
  let calls = 0;
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const config = loadConfig(profilePath('fixture'));
    saveConfig(profilePath('fixture'), { ...config, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 1000 }],
      streamSimple(model, context) {
        const compression = context.messages.some(m => m.role === 'system' && m.content === COMPACT);
        if (!compression) {
          captured.push(structuredClone({ ...context, messages: context.messages.filter(m => m.role !== 'system') }));
          prompts.push(getCurrentSystemPrompt(context.messages));
        }
        const step = compression ? 0 : ++calls;
        const message = compression ? reply([{ type: 'text', text: 'Summary.' }], 'stop')
          : step <= 8 ? reply([{ type: 'toolCall', id: `zoom-${step}`, name: 'zoom', arguments: { id: 0, n: 1 } }], 'toolUse')
          : reply([{ type: 'text', text: 'Done.' }], 'stop');
        message.provider = model.provider; message.model = model.id;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => { stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }); stream.end(); });
        return stream;
      },
    });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [pi => {
        pi.on('context_with_system', event => ({ messages: [...event.messages,
          { role: 'system', content: '', sections: { request: `REQUEST_PROMPT_${++requests}` }, timestamp: 0 }] }));
      }, optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] })).session;
    const errors: string[] = [];
    await session.bindExtensions({ onError: error => errors.push(error.error) });
    await session.prompt(task);
    assert.equal(session.getLastAssistantText(), 'Done.');
    assert.deepEqual(prompts.map(prompt => prompt.match(/REQUEST_PROMPT_\d+/g)),
      Array.from({ length: 9 }, (_, i) => [`REQUEST_PROMPT_${i + 1}`]), 'each tool continuation and refreshed view keeps only its current prompt patch');
    assert.deepEqual(captured.map(c => c.messages.map(m => m.role).join(' ')), [
      'user', 'user assistant toolResult', 'user assistant toolResult assistant toolResult', 'user assistant toolResult assistant toolResult assistant toolResult',
      // Over the threshold: the view now has the turn so far as lines, and the request only the task and the fourth step verbatim.
      'user assistant toolResult', 'user assistant toolResult assistant toolResult', 'user assistant toolResult assistant toolResult assistant toolResult',
      'user assistant toolResult assistant toolResult assistant toolResult assistant toolResult',
      // Over again, counted from the last refresh.
      'user assistant toolResult']);
    const [first, refreshed] = [captured[0].messages[0], captured[4].messages[0]].map(m => textContent(m.content));
    assert.ok(first.endsWith(task) && !first.includes(TURN_REFRESHED));
    assert.ok(refreshed.includes(`\n\n${task}`) && refreshed.endsWith(TURN_REFRESHED), 'the task stays verbatim, then the note');
    const view = refreshed.slice(0, refreshed.indexOf('</chat>'));
    assert.ok(view.includes('|tool: zoom {"id":0,"n":1}') && view.includes('2+1|Summary.'), 'the moved steps are view lines');
    const ids = captured.map(c => c.messages.flatMap(m => m.role === 'assistant' ? m.content.flatMap(b => b.type === 'toolCall' ? [b.id] : []) : []).join(' '));
    assert.deepEqual([ids[4], ids[8]], ['zoom-4', 'zoom-8']);
    const main = join(dir, 'profiles', 'fixture', 'main');
    const kinds = readdirSync(main).flatMap(file => readFileSync(join(main, file), 'utf8').trim().split('\n')).map(line => (JSON.parse(line) as { kind: string }).kind);
    assert.deepEqual(kinds, ['user', ...Array.from({ length: 8 }, () => ['tool', 'echo']).flat(), 'talk'], 'each step logged once');
    assert.deepEqual(errors, []);
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    if (oldBudget === undefined) delete process.env.OPTCHAT_REFRESH_AT; else process.env.OPTCHAT_REFRESH_AT = oldBudget;
    removeDir(dir);
  }
});

test('with fork summaries on, a turn that moves into memory midway is summarized by forks of its last request, without waiting for its end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-refresh-fork-'));
  const oldHome = process.env.OPTCHAT_HOME, oldBudget = process.env.OPTCHAT_REFRESH_AT;
  process.env.OPTCHAT_HOME = dir; process.env.OPTCHAT_REFRESH_AT = '1';
  /** What the model was asked, in order: a `turn` request, or a `fork` writing the line of the message it names. */
  const asked: string[] = [];
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined, calls = 0;
  try {
    createProfile('fixture');
    saveConfig(profilePath('fixture'), { ...loadConfig(profilePath('fixture')), forkSummaries: true, compactor: { provider: 'fixture', model: 'compactor', thinking: 'off' } });
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
    const spec = { reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 1000 };
    runtime.registerProvider('fixture', { baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'anthropic-messages',
      models: [{ id: 'main', name: 'Main', ...spec }, { id: 'compactor', name: 'Compactor', ...spec }],
      streamSimple(model, context, options) {
        const stream = createAssistantMessageEventStream();
        void (async () => {
          // The request as Anthropic would get it, whose hooks OptChat takes the turn from and a fork puts its own in.
          const body = { messages: context.messages.flatMap(m => m.role === 'system' ? [] : [{ role: m.role === 'assistant' ? 'assistant' : 'user', content: [{ type: 'text', text: textContent(m.content) || '-' }] }]) };
          const payload = await options?.onPayload?.(body, model) as typeof body | undefined ?? body;
          const compaction = /Compaction: compress message (\d+)/.exec(JSON.stringify(payload.messages.at(-2)));
          asked.push(model.id === 'compactor' ? 'compactor' : compaction ? `fork ${compaction[1]}` : 'turn');
          const message = compaction || model.id === 'compactor' ? reply([{ type: 'text', text: 'Summary.' }], 'stop')
            : ++calls <= 4 ? reply([{ type: 'toolCall', id: `zoom-${calls}`, name: 'zoom', arguments: { id: 0, n: 1 } }], 'toolUse') : reply([{ type: 'text', text: 'Done.' }], 'stop');
          stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }); stream.end();
        })();
        return stream;
      } });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir); manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'main'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom'] })).session;
    await session.bindExtensions({});
    await session.prompt(`Zoom message 0 four times, then answer. ${'Context for the task. '.repeat(38)}`);
    assert.equal(session.getLastAssistantText(), 'Done.');
    assert.deepEqual([...asked.slice(0, 4), ...asked.slice(4, -1).toSorted(), asked.at(-1)],
      // The task and the zooms' results are over the size kept word for word; the tool calls are not.
      ['turn', 'turn', 'turn', 'turn', 'fork 0', 'fork 2', 'fork 4', 'fork 6', 'fork 8', 'turn']);
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    if (oldBudget === undefined) delete process.env.OPTCHAT_REFRESH_AT; else process.env.OPTCHAT_REFRESH_AT = oldBudget;
    removeDir(dir);
  }
});
