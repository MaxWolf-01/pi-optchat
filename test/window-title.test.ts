import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Children } from '../src/agents.ts';
import { childInput } from '../src/core/messages.ts';
import { Memory } from '../src/memory.ts';
import { windowTitlePrompt } from '../src/prompts.ts';
import { RunHistory } from '../src/runs.ts';
import { MAIN_GUIDANCE } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { cleanTitle, createWindowTitler, titleEvidence } from '../src/window-title.ts';
import { fixtureProvider, type Sent } from './fixtures/rpc-provider.ts';
import { removeDir } from './support.ts';

const user = (content: UserMessage['content']): UserMessage => ({ role: 'user', content, timestamp: 1 });
const image = { type: 'image', data: 'YWJj', mimeType: 'image/png' } as const;
const assistant = (text: string): AssistantMessage => ({ role: 'assistant', content: [{ type: 'thinking', thinking: 'secret idea' },
  { type: 'toolCall', name: 'read', id: 'abc', arguments: { path: 'secret path' } }, { type: 'text', text }],
  model: 'model', provider: 'provider', api: 'openai-completions', stopReason: 'toolUse', timestamp: 2, usage: emptyUsage() });

test('initial titles use the actual opener and only send images to a vision compactor', () => {
  const messages = [user(MAIN_GUIDANCE + 'Not a user request'), user([{ type: 'text', text: '\n\n[Image resized]' }, image]), user('Later topic')];
  assert.equal(titleEvidence(messages, 'initial', false), undefined);
  assert.deepEqual(titleEvidence(messages, 'initial', true), { text: '', images: [image] });
  const mixed = user([{ type: 'text', text: 'UI bug\n\n[Image resized]' }, image]);
  assert.deepEqual(titleEvidence([mixed], 'initial', false), { text: 'USER:\nUI bug', images: [] });
});

test('regeneration retains user decisions before assistant detail and omits views, skill bodies, tools and thinking', () => {
  const first = user(childInput({ view: '<chat>\n0+1|secret memory\n</chat>', task: '<skill name="test" location="/test">\nsecret instructions\n</skill>\n\nKeep the opener' }));
  const evidence = titleEvidence([first, user('Important decision'), ...Array.from({ length: 8 }, () => assistant('xyz'.repeat(1000))),
    assistant('A useful finding'), { role: 'toolResult', timestamp: 3, isError: false, toolName: 'read', toolCallId: 'abc',
      content: [{ type: 'text', text: 'secret result' }] }, user('New scope')], 'regenerate', true);
  assert.ok(evidence && evidence.text.length <= 8000);
  assert.match(evidence.text, /^\[Earlier content truncated\]\n\nUSER:\n\/skill:test Keep the opener\n\nUSER:\nImportant decision/);
  assert.match(evidence.text, /ASSISTANT:\nA useful finding\n\nUSER:\nNew scope$/);
  assert.doesNotMatch(evidence.text, /secret/);
  const long = 'x'.repeat(4000);
  assert.equal(titleEvidence([user(long)], 'regenerate', false)?.text, `USER:\n${long}`, 'spare budget expands the retained input');
});

test('regeneration reserves room for an assistant explanation even after many long user messages', () => {
  const messages = [user('Opener'), assistant('The feed mismatch'), ...Array.from({ length: 6 }, (_, i) => user(`Request ${i}: ${'x'.repeat(3000)}`))];
  const evidence = titleEvidence(messages, 'regenerate', false);
  assert.ok(evidence && evidence.text.length <= 8000);
  assert.match(evidence.text, /Opener.*The feed mismatch.*Request 5/s);
  assert.doesNotMatch(evidence.text, /Request 0/);
});

test('the four picture slots favor the first and most recent screenshots on regeneration', () => {
  const pictures = Array.from({ length: 7 }, (_, i) => ({ ...image, data: String(i) }));
  const messages = [user(pictures.slice(0, 5)), user(pictures.slice(5))];
  assert.deepEqual(titleEvidence(messages, 'initial', true)?.images, pictures.slice(0, 4));
  assert.deepEqual(titleEvidence(messages, 'regenerate', true)?.images, [pictures[0], ...pictures.slice(-3)]);
  assert.equal(titleEvidence(messages, 'regenerate', false), undefined);
});

test('a missing previous title is not quoted as evidence and a long one is bounded', () => {
  assert.doesNotMatch(windowTitlePrompt('regenerate', '   '), /previous title was/);
  assert.match(windowTitlePrompt('regenerate', `  My\n  name ${'x'.repeat(500)}`), /previous title was "My name x{192}"/);
});

test('titles fit on one line and cannot close a report prefix', () => {
  assert.equal(cleanTitle(' “  Fix   [sidebar] layout!”\nExtra detail'), 'Fix sidebar layout');
  assert.equal(cleanTitle('## **Title:** **Fix login redirects.** ##'), 'Fix login redirects');
  assert.equal(cleanTitle('```json\n{"title":"[Fix layout!]"}\n```'), 'Fix layout');
  assert.equal(cleanTitle('{"title":null}'), '');
  assert.equal(cleanTitle('[] ...'), '');
  assert.equal(cleanTitle('a'.repeat(200)).length, 128);
});

async function fixture(t: TestContext, opener = user('A topic'), reasoning = false) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-title-'));
  t.after(() => removeDir(dir));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  const sent: Sent[] = [], limits: (number | undefined)[] = [], usage: AssistantMessage[] = [];
  const control = { respond: (): string | Promise<string> => 'A title' };
  const provider = fixtureProvider(sent, () => control.respond());
  runtime.registerProvider('fixture', { ...provider, models: provider.models?.map(model => ({ ...model, reasoning, input: ['text', 'image'] })),
    streamSimple(model, context, options) {
      limits.push(options?.maxTokens);
      return provider.streamSimple!(model, context, options);
    } });
  const registry = new ModelRegistry(runtime), choice = () => ({ provider: 'fixture', model: 'fixture', thinking: 'off' } as const);
  const children = new Children(new Memory(dir, async input => input.source, () => {}), registry, choice, () => '', async () => {}, () => {}, dir);
  const file = join(dir, 'chat.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'message', message: opener }) + '\n');
  children.history.save({ id: 'abc', task: 'A topic', connected: true, sessionFile: file, cwd: dir, model: 'fixture', thinking: 'off',
    state: 'completed', guidance: [], depth: 1, started: 0, parentSession: 'main' });
  const generate = createWindowTitler(children, registry, choice, reply => usage.push(reply), dir);
  return { dir, children, control, sent, limits, usage, initial: (signal = new AbortController().signal) => generate('abc', { mode: 'initial' }, signal) };
}

test('reasoning models have room to think; a rejected image falls back to text with both attempts accounted for', async t => {
  const f = await fixture(t, user([{ type: 'text', text: 'The layout issue' }, image]), true);
  f.control.respond = async () => {
    if (f.sent.length === 1) throw new Error('Unsupported image dimensions');
    return 'Fix layout';
  };
  assert.equal(await f.initial(), 'Fix layout');
  assert.deepEqual(f.limits, [undefined, undefined]);
  assert.deepEqual(f.usage.map(attempt => attempt.stopReason), ['error', 'stop']);
  assert.match(f.sent[0].messages.join(), /image\/png/);
  assert.doesNotMatch(f.sent[1].messages.join(), /image\/png/);
  assert.match(f.sent[1].last, /The layout issue/);
});

test('an image-only request does not retry with an empty prompt', async t => {
  const f = await fixture(t, user([image]));
  f.control.respond = async () => { throw new Error('Unsupported image dimensions'); };
  await assert.rejects(f.initial(), /Unsupported image dimensions/);
  assert.equal(f.sent.length, 1);
});

test('an initial request neither replaces a title set during generation nor spends another call on it', async t => {
  const f = await fixture(t);
  const history = f.children.history, run = history.records.get('abc')!;
  f.control.respond = () => { history.save({ ...run, title: 'Existing title' }); return 'Late title'; };
  assert.equal(await f.initial(), 'Existing title');
  assert.equal(await f.initial(), 'Existing title');
  assert.deepEqual(f.limits, [512]);
  history.save({ ...run, connected: false });
  await assert.rejects(f.initial(), /connected conversation/);
});

test('an aborted or failed title request releases the window for retry and only success updates views', async t => {
  const f = await fixture(t), controller = new AbortController();
  const changes: (string | undefined)[] = [];
  f.children.subscribe(() => changes.push(f.children.history.records.get('abc')?.title));
  f.control.respond = () => { controller.abort(); return 'Cancelled'; };
  await assert.rejects(f.initial(controller.signal), /abort/i);
  f.control.respond = async () => { throw new Error('Provider failed'); };
  await assert.rejects(f.initial(), /Provider failed/);
  f.control.respond = () => 'Try again';
  assert.equal(await f.initial(), 'Try again');
  assert.deepEqual(changes, ['Try again']);
});

test('a late model response does not resurrect a deleted run', async t => {
  const f = await fixture(t);
  f.control.respond = () => { f.children.history.remove('abc'); return 'A title'; };
  assert.equal(await f.initial(), undefined);
  assert.equal(f.children.history.records.has('abc'), false);
  assert.equal(new RunHistory(f.dir).records.has('abc'), false);
});
