import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { createForkCompressor, Turns } from '../src/fork.ts';
import { cachePayload } from '../src/core/cache.ts';
import { AT_WORK } from '../src/core/prompts.ts';
import { Memory } from '../src/memory.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';
import { Refused, type Compression } from '../src/core/memory.ts';

const model = { api: 'anthropic-messages', provider: 'anthropic', id: 'claude-opus-5-5' } as Model<Api>;
/** A registry whose model answers each request with the next of `replies`, a line or a whole reply, and keeps the payloads it was sent. */
function registry(replies: (string | Partial<AssistantMessage>)[]) {
  const sent: Record<string, unknown>[] = [];
  const fake = {
    streamSimple: (_model: Model<Api>, _context: unknown, options: { onPayload: () => Record<string, unknown> }) => {
      sent.push(options.onPayload());
      const next = replies.shift() ?? '';
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: typeof next === 'string' ? next : '' }], api: model.api, provider: model.provider,
        model: model.id, timestamp: 0, stopReason: 'stop', usage: emptyUsage(), ...typeof next === 'string' ? {} : next };
      return { result: async () => message };
    },
  };
  return { sent, registry: fake as unknown as ModelRegistry };
}
const turn = {
  model,
  payload: { model: 'claude-opus-5-5', system: [{ type: 'text', text: 'system' }], tools: [{ name: 'zoom' }], thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    messages: [{ role: 'user', content: [{ type: 'text', text: '<chat>\n0+1|user: hi\n</chat>' }] }, { role: 'system', content: [], output_config: { effort: 'medium' } }] },
  answer: 'the reply',
};
const input: Compression = { context: 'unused', source: `echo: ${'x'.repeat(900)}`, part: { l: 0, i: 3 }, images: [] };
const noFallback = async () => { throw new Error('fallback used'); };

test('a fork resends the turn\'s request unchanged, then its reply, the task, and the effort for the task', async () => {
  const { sent, registry: models } = registry(['a short line']);
  const turns = new Turns(); turns.finish(turn);
  const line = await createForkCompressor(models, turns, () => 'low', noFallback)(input, AbortSignal.timeout(1000));
  assert.equal(line, 'a short line');
  const [payload] = sent, messages = payload.messages as { role: string; content: { text?: string }[]; output_config?: unknown }[];
  for (const key of ['model', 'system', 'tools', 'thinking', 'output_config']) assert.deepEqual(payload[key], turn.payload[key as keyof typeof turn.payload], key);
  assert.deepEqual(messages.slice(0, 2), turn.payload.messages, 'the turn\'s messages are the prefix');
  assert.deepEqual(messages.slice(2).map(m => m.role), ['assistant', 'user', 'system']);
  assert.equal(messages[2].content[0].text, 'the reply');
  assert.match(messages[3].content[0].text!, /^Compaction: compress message 3/);
  assert.deepEqual(messages[4].output_config, { effort: 'low' });
});

test('a line over the limit is asked for again in the same conversation, and the shortest is kept', async () => {
  const { sent, registry: models } = registry(['y'.repeat(700), 'short enough']);
  const turns = new Turns(); turns.finish(turn);
  assert.equal(await createForkCompressor(models, turns, () => 'low', noFallback)(input, AbortSignal.timeout(1000)), 'short enough');
  const second = sent[1].messages as { role: string; content: { text?: string }[] }[];
  assert.deepEqual(second.slice(-2).map(m => m.role), ['assistant', 'user']);
  assert.match(second.at(-1)!.content[0].text!, /^Too long: your line is 700 bytes/);
});

test('a refused fork is a Refused, so memory keeps the source\'s start; an empty or cut-off reply is asked again', async () => {
  const turns = new Turns(); turns.finish(turn);
  const refusal = registry([{ stopReason: 'error', rawStopReason: 'refusal', errorMessage: 'The model refused to complete the request' }]);
  await assert.rejects(createForkCompressor(refusal.registry, turns, () => 'low', noFallback)(input, AbortSignal.timeout(1000)), Refused);
  const cutOff = registry(['', { content: [{ type: 'text', text: 'half a li' }], stopReason: 'length' }, 'a whole line']);
  assert.equal(await createForkCompressor(cutOff.registry, turns, () => 'low', noFallback)(input, AbortSignal.timeout(1000)), 'a whole line');
  await assert.rejects(createForkCompressor(registry([]).registry, turns, () => 'low', noFallback)(input, AbortSignal.timeout(1000)), Refused);
});

test('a fork waits while a turn runs and forks the turn that ended; before any turn, and for a message with images, the fallback writes the line', async () => {
  const { sent, registry: models } = registry(['line']);
  const turns = new Turns();
  const compactor = async () => 'from the compactor';
  assert.equal(await createForkCompressor(models, turns, () => 'low', compactor)(input, AbortSignal.timeout(1000)), 'from the compactor');
  turns.start();
  const pending = createForkCompressor(models, turns, () => 'low', noFallback)(input, AbortSignal.timeout(1000));
  await new Promise(setImmediate);
  assert.equal(sent.length, 0, 'nothing is sent while the turn runs');
  turns.finish({ ...turn, answer: 'the newer reply' });
  assert.equal(await pending, 'line');
  assert.equal((sent[0].messages as { content: { text?: string }[] }[])[2].content[0].text, 'the newer reply');
  const image = { name: 'a'.repeat(16), image: { type: 'image' as const, data: '', mimeType: 'image/png' } };
  assert.equal(await createForkCompressor(models, turns, () => 'low', compactor)({ ...input, images: [image] }, AbortSignal.timeout(1000)), 'from the compactor');
});

test('a merge is sent the turns\' tools and system prompt, then the compactions\' view and the task, at once even while a turn runs', async () => {
  const { sent, registry: models } = registry(['merged line']);
  const turns = new Turns(); turns.finish(turn); turns.start();
  const view = `<chat>\n${Array.from({ length: 9 }, (_, i) => `${i}+1|line ${i}`).join('\n')}\n</chat>`;
  const merge: Compression = { context: view, source: `${'a'.repeat(300)}\n${'b'.repeat(300)}`, part: { l: 1, i: 0 }, images: [] };
  assert.equal(await createForkCompressor(models, turns, () => 'low', noFallback)(merge, AbortSignal.timeout(1000)), 'merged line');
  const [payload] = sent, messages = payload.messages as { role: string; content: { text?: string; cache_control?: unknown }[]; output_config?: unknown }[];
  for (const key of ['model', 'system', 'tools']) assert.deepEqual(payload[key], turn.payload[key as keyof typeof turn.payload], key);
  assert.deepEqual(messages.map(m => m.role), ['user', 'system']);
  assert.equal(messages[0].content.slice(0, -1).map(b => b.text).join(''), view, 'the compactions\' view, whole, in marked blocks');
  assert.ok(messages[0].content.some(b => b.cache_control), 'the view carries cache marks');
  assert.match(messages[0].content.at(-1)!.text!, /Compaction: merge lines 0\+1 and 1\+1/);
  assert.deepEqual(messages[1].output_config, { effort: 'low' });
});

test('a message the forked turn holds is named by its start and end; one it does not hold is quoted whole', async () => {
  const { sent, registry: models } = registry(['line', 'line']);
  const held = `read: ${'the file says this and that. '.repeat(40)}the end of the file`;
  const turns = new Turns();
  turns.finish({ ...turn, payload: { ...turn.payload, messages: [...turn.payload.messages, { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: held.slice(6) }] }] }] } });
  const compress = createForkCompressor(models, turns, () => 'low', noFallback);
  await compress({ context: 'unused', source: `echo: ${held}`, part: { l: 0, i: 7 }, images: [] }, AbortSignal.timeout(1000));
  // Another run of the same command: only its start differs.
  const other = { ...input, source: `echo: read: another file. ${held.slice(6)}` };
  await compress(other, AbortSignal.timeout(1000));
  const task = (n: number) => (sent[n].messages as { content: { text?: string }[] }[]).at(-2)!.content[0].text!;
  assert.match(task(0), /the tool result above in this conversation/);
  assert.ok(!task(0).includes(held), 'the held message is not repeated');
  assert.ok(task(1).includes(other.source), 'a message the turn does not hold is quoted whole');
});

test('with gist on, a merge of 8 messages or more is asked to open with their gist', async () => {
  const { sent, registry: models } = registry(['l', 'l']);
  const turns = new Turns(); turns.finish(turn);
  const compress = createForkCompressor(models, turns, () => 'low', noFallback, { gist: () => true });
  const view = '<chat>\n0+1|a\n</chat>', source = `${'a'.repeat(300)}\n${'b'.repeat(300)}`;
  await compress({ context: view, source, part: { l: 3, i: 0 }, images: [] }, AbortSignal.timeout(1000));
  await compress({ context: view, source, part: { l: 2, i: 0 }, images: [] }, AbortSignal.timeout(1000));
  const task = (n: number) => (sent[n].messages as { content: { text?: string }[] }[])[0].content.at(-1)!.text!;
  assert.match(task(0), /These lines stand for 8 messages\. Open with their gist/);
  assert.doesNotMatch(task(1), /gist/);
});

test('merges of one batch share the compactions\' view: the first writes it to the cache, and the rest are sent once it has answered', async () => {
  const sent: unknown[] = [], answers: (() => void)[] = [];
  const models = { streamSimple: (_model: unknown, _context: unknown, options: { onPayload: () => unknown }) => {
    sent.push(options.onPayload());
    return { result: () => new Promise(resolve => answers.push(() => resolve({ role: 'assistant', content: [{ type: 'text', text: 'line' }], stopReason: 'stop', usage: emptyUsage() }))) };
  } } as unknown as ModelRegistry;
  const turns = new Turns(); turns.finish(turn);
  const compress = createForkCompressor(models, turns, () => 'low', noFallback), signal = AbortSignal.timeout(1000);
  const context = `<chat>\n${Array.from({ length: 9 }, (_, i) => `${i}+1|line ${i}`).join('\n')}\n</chat>`, source = `${'a'.repeat(300)}\n${'b'.repeat(300)}`;
  const lines = Promise.all([0, 1, 2].map(i => compress({ context, source, part: { l: 1, i }, images: [] }, signal)));
  await new Promise(setImmediate);
  assert.equal(sent.length, 1);
  answers[0]();
  await new Promise(setImmediate);
  assert.equal(sent.length, 3);
  answers.slice(1).forEach(answer => answer());
  assert.deepEqual(await lines, ['line', 'line', 'line']);
});

for (const lazy of [true, false]) test(`before the first turn, a message gets its line though a batch of merges waits for that turn (lazy merges ${lazy})`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-fork-')), text = `a message ${'detail '.repeat(90)}`, line = 'y'.repeat(400);
  const { sent, registry: models } = registry(Array.from({ length: 200 }, () => line));
  let memory = await Memory.open(dir, async () => line, { warn: () => {}, lazy: true });
  try {
    for (let i = 0; i < 40; i++) memory.append('user', text);
    await memory.settle(AbortSignal.timeout(2000)); await memory.close();
    // More merges are due as it opens than are built at once, and then an unanswered input is recovered.
    const turns = new Turns(), compacted: number[] = [];
    const compactor = async (input: Compression) => { compacted.push(input.part.l); return line; };
    memory = await Memory.open(dir, createForkCompressor(models, turns, () => 'low', compactor), { warn: () => {}, budget: 10_000, lazy, mergesAfter: turns.begun });
    memory.append('user', text);
    await memory.settle(AbortSignal.timeout(2000));
    assert.equal(memory.pending, 0);
    assert.deepEqual([sent.length, compacted], [0, [0]], 'the compactor wrote the message\'s line, and nobody a merge');
    turns.finish(turn);
    await memory.settle(AbortSignal.timeout(2000), 'tree');
    assert.ok(sent.length > 8, 'then the batch');
  } finally { await memory.close(); removeDir(dir); }
});

test('a fork writes nothing new to the cache: its marks sit where the turn or the compactions\' view was cached, not on the task', async () => {
  const { sent, registry: models } = registry(['line', 'line']);
  const turns = new Turns(); turns.finish({ ...turn, payload: cachePayload(structuredClone(turn.payload)) as Record<string, unknown> });
  const compress = createForkCompressor(models, turns, () => 'low', noFallback);
  await compress(input, AbortSignal.timeout(1000));
  await compress({ context: `<chat>\n${Array.from({ length: 9 }, (_, i) => `${i}+1|line ${i}`).join('\n')}\n</chat>`, source: `${'a'.repeat(300)}\n${'b'.repeat(300)}`, part: { l: 1, i: 0 }, images: [] }, AbortSignal.timeout(1000));
  const leaf = sent[0].messages as { content: { cache_control?: unknown }[] }[];
  assert.ok(leaf[0].content.at(-1)!.cache_control, 'the turn\'s last message carries the mark');
  assert.ok(!leaf.slice(1).some(m => m.content.some(b => b.cache_control)), 'nothing after it does');
  const merge = sent[1].messages as { content: { text?: string; cache_control?: unknown }[] }[];
  assert.ok(!merge[0].content.at(-1)!.cache_control, 'the task is not marked');
});

test('a message\'s line reads the turn\'s cache with the turn\'s own lifetime; a merge writes its view for 5 minutes', async () => {
  const { sent, registry: models } = registry(['line', 'line']);
  const hour = { type: 'ephemeral', ttl: '1h' };
  const marked = { ...turn.payload, messages: [{ role: 'user', content: [{ type: 'text', text: '<chat>\n0+1|user: hi\n</chat>', cache_control: hour }] }, turn.payload.messages[1]] };
  const turns = new Turns(); turns.finish({ ...turn, payload: marked });
  const compress = createForkCompressor(models, turns, () => 'low', noFallback);
  await compress(input, AbortSignal.timeout(1000));
  await compress({ context: `<chat>\n${Array.from({ length: 9 }, (_, i) => `${i}+1|line ${i}`).join('\n')}\n</chat>`, source: `${'a'.repeat(300)}\n${'b'.repeat(300)}`, part: { l: 1, i: 0 }, images: [] }, AbortSignal.timeout(1000));
  const marks = (payload: unknown) => [...JSON.stringify(payload).matchAll(/"cache_control":(\{[^}]*\})/g)].map(m => JSON.parse(m[1]));
  assert.deepEqual(marks(sent[0]), [hour]);
  assert.ok(marks(sent[1]).length > 0 && marks(sent[1]).every(m => !('ttl' in m)));
});

test('a turn whose request ended on a status line is forked within Anthropic\'s 4 marks, the status line unmarked', async () => {
  const { sent, registry: models } = registry(['line']);
  const view = `<chat>\n${Array.from({ length: 200 }, (_, i) => `${i}+1|line ${i}`).join('\n')}\n</chat>`;
  const payload = cachePayload(structuredClone({ ...turn.payload, messages: [
    { role: 'user', content: [{ type: 'text', text: view }] },
    { role: 'user', content: [{ type: 'text', text: 'the new input' }] },
    { role: 'user', content: [{ type: 'text', text: `${AT_WORK}at work` }] },
  ] })) as Record<string, unknown>;
  const turns = new Turns(); turns.finish({ ...turn, payload });
  await createForkCompressor(models, turns, () => 'low', noFallback)(input, AbortSignal.timeout(1000));
  const marks = [...JSON.stringify(sent[0]).matchAll(/"cache_control"/g)].length;
  assert.equal(marks, 4, 'the view\'s 3 marks and the turn\'s');
  const messages = sent[0].messages as { content: { text?: string; cache_control?: unknown }[] }[];
  assert.ok(!messages.find(m => m.content[0]?.text?.startsWith(AT_WORK))!.content.at(-1)!.cache_control, 'the status line is not marked');
});
