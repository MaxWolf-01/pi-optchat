import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createCompressor } from '../src/compactor.ts';
import { COMPACT, compaction } from '../src/core/prompts.ts';
import { createHandoffSummarizer } from '../src/handoff.ts';
import type { RunInfo } from '../src/runs.ts';
import { bytes, NODE, Refused } from '../src/core/memory.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

let sentReasoning: string | undefined;
let sentStep = '';
let sentRetry = '';
/** A fake model whose first reply is `first` bytes long and whose retries default to 400 bytes. `firstEnd` makes the first `ends` replies no summary. */
async function attempts(first: number, { source = 'user: ' + 'a long message '.repeat(70), merge = false, accepted, reservedBytes, retry = 400, first: text = 'x', firstEnd, ends = 1 }:
  { source?: string; merge?: boolean; accepted?: number; reservedBytes?: number; retry?: number; first?: string; firstEnd?: 'length' | 'toolUse' | 'silent'; ends?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-size-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  let calls = 0;
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    // Like Sonnet 5.5: thinking can't be turned off.
    models: [{ id: 'compactor', name: 'Synthetic compactor', reasoning: true, thinkingLevelMap: { off: null, minimal: null }, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context, options) {
      sentReasoning = options?.reasoning;
      const request = context.messages.find(m => m.role === 'user')?.content;
      sentStep = Array.isArray(request) ? request.map(c => c.type === 'text' ? c.text : '').at(-1) ?? '' : request ?? '';
      const last = context.messages.at(-1);
      sentRetry = context.messages.length > 1 && last?.role === 'user' && typeof last.content === 'string' ? last.content : '';
      const stream = createAssistantMessageEventStream();
      const end = calls < ends ? firstEnd ?? 'stop' : 'stop';
      const line = { type: 'text' as const, text: calls++ ? 'x'.repeat(retry) : text.repeat(first) };
      // A silent reply spends all its output thinking and stops normally, with no text.
      const stop = end === 'silent' ? 'stop' : end;
      const message: AssistantMessage = { role: 'assistant', content: end === 'silent' ? [{ type: 'thinking', thinking: 'both lines say the same thing' }] : [line,
        ...end === 'toolUse' ? [{ type: 'toolCall' as const, id: 'call-1', name: 'zoom', arguments: { id: 0 } }] : []], api: model.api,
        provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: stop, usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: stop, message }); stream.end(); });
      return stream;
    },
  });
  try {
    const compress = createCompressor(new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'compactor', thinking: 'off' }),
      { accepted: accepted === undefined ? undefined : () => accepted });
    const line = await compress({ context: '<chat>\n</chat>', source, historical: !!reservedBytes, reservedBytes, part: merge ? { l: 1, i: 0 } : { l: 0, i: 0 }, images: [] }, new AbortController().signal);
    return { calls, bytes: line.length };
  } finally { removeDir(dir); }
}

test('a summary up to 640 bytes is kept; one over 640 is retried', async () => {
  assert.deepEqual(await attempts(640), { calls: 1, bytes: 640 });
  assert.deepEqual(await attempts(641), { calls: 2, bytes: 400 });
});

test('the import header shares the summary budget, including on retry, without charging twice for copied heads', async () => {
  const reservedBytes = bytes('[IMP 2026-10-02..2026-11-23] '), limit = NODE - reservedBytes;
  const options = { accepted: NODE, reservedBytes };
  assert.deepEqual(await attempts(1, { ...options, first: '[IMP 2025-03-01] ' + 'x'.repeat(limit) }), { calls: 1, bytes: limit });
  assert.deepEqual(await attempts(limit + 1, options), { calls: 2, bytes: 400 });
  assert.match(sentStep, /Imported talk belongs to the named assistant/);
  assert.ok(sentStep.includes(`\n${'-'.repeat(limit)}\n`));
  assert.ok(sentRetry.includes(`over the ${limit}-byte limit`));
});

test('after five long answers the import body can use the full tolerance left by its header', async () => {
  const reservedBytes = bytes('[IMP 2026-11-23] ');
  assert.deepEqual(await attempts(800, { reservedBytes, retry: 700, accepted: 640 }), { calls: 5, bytes: 640 - reservedBytes });
  assert.deepEqual(await attempts(800, { reservedBytes: NODE + 1, accepted: NODE }), { calls: 5, bytes: 1 });
  assert.ok(sentStep.includes('\n-\n'));
  assert.deepEqual(await attempts(NODE + 1, { reservedBytes: -5, accepted: NODE }), { calls: 2, bytes: 400 });
  assert.ok(sentStep.includes(`\n${'-'.repeat(NODE)}\n`));
});

test('a reply cut off at the token limit, one that calls a tool, or one with no text at all is no summary: it is asked again', async () => {
  assert.deepEqual(await attempts(100, { firstEnd: 'length' }), { calls: 2, bytes: 400 }, 'a short line cut off by stopReason length');
  assert.deepEqual(await attempts(100, { firstEnd: 'toolUse' }), { calls: 2, bytes: 400 }, 'a short line beside a tool call');
  assert.deepEqual(await attempts(100, { firstEnd: 'silent' }), { calls: 2, bytes: 400 }, 'thinking only, no text');
  // 5 of them are a refusal, so the node is not asked again (#193).
  const refused = (error: Error) => error instanceof Refused && error.message === 'Compactor returned no whole line in 5 tries.';
  await assert.rejects(attempts(100, { firstEnd: 'length', ends: 5 }), refused);
  await assert.rejects(attempts(100, { firstEnd: 'silent', ends: 5 }), refused);
});

test('the profile\'s summary size tolerance decides when a line is retried', async () => {
  assert.deepEqual(await attempts(513, { accepted: 512 }), { calls: 2, bytes: 400 }, '512 is Victor\'s strict rule');
  assert.deepEqual(await attempts(700, { accepted: 700 }), { calls: 1, bytes: 700 });
});

test('a thinking level the model can\'t take is clamped like Pi does, not sent as none (which Sonnet 5.5 runs at high effort)', async () => {
  await attempts(400);
  assert.equal(sentReasoning, 'low', 'the fixture asks for "off"');
});

test('a merge that is not smaller than the two lines it replaces is retried', async () => {
  const children = ['a'.repeat(280), 'b'.repeat(280)].join('\n'); // 561 bytes
  assert.deepEqual(await attempts(590, { source: children, merge: true }), { calls: 2, bytes: 400 });
  assert.deepEqual(await attempts(590, { source: 'c'.repeat(1000), merge: true }), { calls: 1, bytes: 590 });
});

test('the task is the recipe\'s, with a 512-dash ruler for the size, and a merge names its lines and messages', () => {
  assert.match(COMPACT, /For a single message it ends just before\s+that message; for a merge it ends at the pair/);
  const ruler = '-'.repeat(NODE);
  assert.equal(compaction({ source: 'user: hi', part: { l: 0, i: 40 }, images: [] }),
    `Compaction: compress message 40 into one line of at most 512 bytes\n(about 70 words), the length of this ruler:\n${ruler}\n`
    + `Summarize only what message 40 itself says, does, proposes, or asks, as a record in the past tense ("asked whether to…", "offered to…"). Any reply or later outcome belongs to its own line.\n<input>\nuser: hi\n</input>`);
  assert.equal(compaction({ source: 'a\nb', part: { l: 3, i: 5 }, images: [] }),
    `Compaction: merge lines 40+4 and 44+4, adjacent, into one line of at most\n512 bytes (about 70 words), the length of this ruler:\n${ruler}\n`
    + `<chat> may hold their messages, 40 to 47, in more detail: take details\nof them from there too.\n<input>\na\nb\n</input>`);
});

test('a line over the limit is sent back with the recipe\'s "Too long" cut, and an id+n| head copied from the view is dropped', async () => {
  const source = 'user: ' + 'a long message '.repeat(70);
  assert.deepEqual(await attempts(700, { source }), { calls: 2, bytes: 400 });
  assert.ok(sentStep.startsWith('\n\nCompaction:'), 'the task starts its own paragraph: OpenAI joins text blocks with nothing between them');
  assert.ok(sentStep.endsWith(`<input>\n${source}\n</input>`));
  assert.equal(sentRetry, `Too long: your line is 700 bytes, over the 512-byte limit. Write\nthe whole line again for the same <input>, cutting just enough of the\nleast valuable items to fit before this cut:\n${'x'.repeat(NODE)}| ← LIMIT`);
  assert.deepEqual(await attempts(1, { first: '12+4|user: kept' }), { calls: 1, bytes: 'user: kept'.length });
});

test('handoffs clamp the compactor\'s thinking level too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-size-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  let sent: string | undefined;
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'compactor', name: 'Synthetic compactor', reasoning: true, thinkingLevelMap: { off: null, minimal: null }, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, _context, options) {
      sent = options?.reasoning;
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Handoff.' }], api: model.api,
        provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  try {
    const summarize = createHandoffSummarizer(new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'compactor', thinking: 'off' }), () => {});
    const run: RunInfo = { id: 'a1', task: 'Task', cwd: dir, model: 'optchat-test/compactor', thinking: 'off', parentSession: 'main', started: 0, depth: 1, state: 'completed', guidance: [] };
    assert.equal(await summarize(run, []), 'Handoff.');
    assert.equal(sent, 'low', 'the fixture asks for "off"');
  } finally { removeDir(dir); }
});
