import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { controlImport, historyRoots, parseImportedEntry, previewImport, readConversation, readImport, readMemory, scanChatGPT, scanClaudeMemories, scanLocal, startImport, type Conversation, type ImportedEntry, type ImportStatus } from '../src/files.ts';
import { Memory } from '../src/memory.ts';
import { bytes, head, NODE, SOURCE, type Compression } from '../src/core/memory.ts';
import { discardImport, pendingImport, prepareImport, runImport } from '../src/import/job.ts';
import { estimate, parseSelection, select, stageSelection } from '../src/import/plan.ts';
import { createProfile, describeOwner, loadConfig, lockProfile, memoryDirectory, profilePath, profileSocket, saveConfig, type ModelChoice } from '../src/profiles.ts';
import { COMPACT } from '../src/core/prompts.ts';
import { createCompressor as createCoreCompressor } from '../src/core/compactor.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

const lines = (path: string, items: unknown[]) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, items.map(i => JSON.stringify(i)).join('\n') + '\n'); };
// Over a node's 512 bytes, so each needs a summary from the compactor.
const long = (what: string) => `${what} `.repeat(120);
/** A Claude Code and a Codex conversation under `home`, Codex's a day earlier. */
function histories(home: string) {
  const claude = (uuid: string, role: 'user' | 'assistant', text: string) => ({ type: role, uuid, sessionId: 'claude-1', cwd: '/app', timestamp: '2026-03-02T10:00:00.000Z',
    message: { role, content: role === 'user' ? text : [{ type: 'text', text }], ...role === 'assistant' && { stop_reason: 'end_turn' } } });
  lines(join(home, '.claude/projects/app/claude-1.jsonl'), [claude('u1', 'user', long('claude question')), claude('a1', 'assistant', long('claude answer'))]);
  const row = (payload: unknown) => ({ type: 'response_item', timestamp: '2026-03-01T10:00:00.000Z', payload });
  lines(join(home, '.codex/sessions/codex-1.jsonl'), [
    { type: 'session_meta', timestamp: '2026-03-01T10:00:00.000Z', payload: { id: 'codex-1', cwd: '/app', timestamp: '2026-03-01T10:00:00.000Z' } },
    row({ type: 'message', role: 'user', content: [{ type: 'input_text', text: long('codex question') }] }),
    row({ type: 'message', role: 'assistant', channel: 'final', content: [{ type: 'output_text', text: long('codex answer') }] }),
  ]);
}
async function scanned(home: string) {
  const [claude, codex] = await Promise.all([scanLocal('claude', await historyRoots('claude', home)), scanLocal('codex', await historyRoots('codex', home))]);
  return [...claude.conversations, ...codex.conversations];
}
const temp = (name: string) => mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), name));

test('an app scans a home of its choosing and previews conversations from several sources at once', async () => {
  const dir = temp('oc-import-preview-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  try {
    histories(home); createProfile('fixture');
    const conversations = await scanned(home);
    assert.deepEqual(conversations.map(c => [c.source, c.id]), [['claude', 'claude-1'], ['codex', 'codex-1']]);
    const preview = await previewImport(profilePath('fixture'), conversations);
    assert.deepEqual([preview.conversations, preview.added, preview.skipped, preview.warnings, preview.memory], [2, 4, 0, [], { messages: 0, summaries: 0 }]);
    // Empty memory: rebuild indexes the same text, and both count the two conversation notes too (6 entries: 6 leaves + 4 merges = 10 summaries).
    assert.ok(preview.append.tokens > 4 * 120 * 3 && preview.append.tokens === preview.rebuild.tokens);
    assert.deepEqual([preview.append.summaries, preview.append.merges, preview.append.longLeaves], [10, 4, 4]);
    assert.deepEqual([preview.rebuild.summaries, preview.rebuild.merges, preview.rebuild.longLeaves], [10, 4, 4]);
  } finally {
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('preview and staging combine local conversations, ChatGPT and parsed picks, preferring local provenance on duplicates', async () => {
  const dir = temp('oc-mixed-'), entries = join(dir, 'entries.jsonl'), chatgpt = join(dir, 'export.json');
  try {
    histories(dir);
    const [claude, codex] = await scanned(dir);
    writeFileSync(chatgpt, JSON.stringify([{ id: 'chat', mapping: { u: { message: { author: { role: 'user' }, content: 'hello' } } } }]));
    const conversations = [claude, ...(await scanChatGPT(chatgpt)).conversations];
    const project = 'devbox:/home/me/repo';
    const copy = await readConversation({ ...claude, project });
    assert.deepEqual(copy.entries.map(e => e.receipt), (await readConversation(claude)).entries.map(e => e.receipt));
    assert.equal(copy.entries[0].origin?.project, project);
    const remote = await readConversation({ ...codex, project });
    rmSync(codex.file);
    const parsed = { entries: [...copy.entries, ...remote.entries], warnings: ['devbox: unsupported record'], conversations: 2 };
    const preview = await previewImport(dir, conversations, undefined, parsed);
    assert.deepEqual([preview.conversations, preview.added, preview.skipped, preview.warnings], [4, 5, 2, parsed.warnings]);

    lines(entries, parsed.entries);
    const choice = parseSelection(JSON.stringify({ conversations, mode: 'append', entries, chatgpt }));
    const memory = await readMemory(dir), staged = await stageSelection(memory, choice);
    assert.equal(staged.skipped, 2);
    assert.deepEqual(staged.entries.filter(e => e.kind === 'note').map(e => e.origin?.project), ['/app', 'ChatGPT', project]);
    assert.deepEqual(estimate(memory, staged.entries, 'append'), preview.append);
  } finally { removeDir(dir); }
});

test('remote-only JSONL keeps Unicode separators inside messages and strips extra fields before staging', async () => {
  const dir = temp('oc-remote-'), entries = join(dir, 'entries.jsonl');
  try {
    const origin = { source: 'codex', conversation: 'c', message: 'm', title: 'Remote', project: 'lab:/app' };
    const entry = { kind: 'user', text: `one\u2028${'🌊'.repeat(20_000)}\u2029three`, date: '2026-03-01T00:00:00.000Z', receipt: 'import:1', origin };
    const raw = { ...entry, i: 999, extra: true, origin: { ...origin, extra: 'ignore' } };
    assert.deepEqual(parseImportedEntry(raw), entry);
    assert.equal(parseImportedEntry({ ...raw, receipt: 'bad' }), undefined);
    const reply = { kind: 'talk', text: 'ok', date: entry.date, receipt: 'import:2' };
    writeFileSync(entries, `${JSON.stringify(raw)}\r\n\n${JSON.stringify({ ...reply, extra: true })}`);
    const staged = await stageSelection(await readMemory(dir), { conversations: [], entries, mode: 'append' });
    assert.deepEqual(staged.entries.slice(1), [entry, reply]); // After the conversation note.
  } finally { removeDir(dir); }
});

test('empty parsed selections add nothing and a pre-aborted import never opens the file', async () => {
  const dir = temp('oc-empty-'), entries = join(dir, 'entries.jsonl');
  try {
    const memory = await readMemory(dir), selection = { conversations: [], entries, mode: 'append' as const };
    const reason = new Error('cancelled before open');
    await assert.rejects(stageSelection(memory, selection, AbortSignal.abort(reason)), error => error === reason);
    for (const blank of ['', '\n', ' \t\r\n']) {
      writeFileSync(entries, blank);
      await assert.rejects(stageSelection(memory, selection), /Nothing new to import/);
    }
  } finally { removeDir(dir); }
});

test('invalid parsed entries stop the entire selection, including valid picks before the bad line', async () => {
  const dir = temp('oc-invalid-'), entries = join(dir, 'entries.jsonl');
  try {
    histories(dir);
    const conversations = await scanned(dir), memory = await readMemory(dir);
    for (const bad of [null, '', []]) assert.throws(() => parseSelection(JSON.stringify({ conversations, mode: 'append', entries: bad })), /Invalid import selection/);
    const [entry] = (await readConversation(conversations[0])).entries;
    for (const bad of ['{', 'null', JSON.stringify({ ...entry, kind: 'bogus' }), JSON.stringify({ ...entry, receipt: 'wrong' }),
      JSON.stringify({ ...entry, receipt: 'import:' }), JSON.stringify({ ...entry, receipt: 1 }), JSON.stringify({ ...entry, origin: {} })]) {
      writeFileSync(entries, `${JSON.stringify(entry)}\n${bad}\n`);
      await assert.rejects(stageSelection(memory, { conversations, entries, mode: 'append' }), /Invalid imported entry at .*entries.jsonl:2/);
    }
  } finally { removeDir(dir); }
});

test('estimate and previewImport match staging for longLeaves, merges, unbuilt leaves, deduped notes, empty sets and claude-memory', async () => {
  const dir = temp('oc-import-leaves-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  let memory: Memory | undefined;
  try {
    createProfile('fixture');
    const profile = profilePath('fixture');
    memory = new Memory(profile, async () => 'summary');
    // Existing memory: 1 short native, 1 exact 512-byte native (<= NODE, not long), 1 long native (> NODE).
    // Settled tree for 3 entries has 3 leaves + 1 merge = 4 nodes.
    memory.append('user', 'short native', '2026-03-01T00:00:00.000Z');
    const exactNative = 'x'.repeat(NODE - bytes('user: '));
    assert.equal(bytes(`user: ${exactNative}`), NODE);
    memory.append('user', exactNative, '2026-03-01T00:01:00.000Z');
    memory.append('talk', `${exactNative}z`, '2026-03-01T00:02:00.000Z');
    await memory.settle(undefined, 'tree');
    await memory.close();

    // Direct estimate() check including UTF-8 multi-byte chars, [IMP <day>] head length, and merges (total 6 -> 4 total merges, 1 built).
    const impHead = head({ kind: 'user', date: '2026-03-02T10:00:00.000Z', origin: { source: 'claude', conversation: 'c', message: 'm', title: 't' } });
    const exactImp = 'a'.repeat(NODE - bytes(`${impHead}: `));
    const overByHead = 'a'.repeat(NODE - bytes('user: ')); // <= 512 without [IMP ...], > 512 with [IMP ...]
    const utf8Over = 'é'.repeat(250); // 250 chars, 500 UTF-8 bytes + head > 512
    const staged = [
      { kind: 'user' as const, text: exactImp, date: '2026-03-02T10:00:00.000Z', receipt: 'import:1', origin: { source: 'claude', conversation: 'c', message: '1', title: 't' } },
      { kind: 'user' as const, text: overByHead, date: '2026-03-02T10:01:00.000Z', receipt: 'import:2', origin: { source: 'claude', conversation: 'c', message: '2', title: 't' } },
      { kind: 'user' as const, text: utf8Over, date: '2026-03-02T10:02:00.000Z', receipt: 'import:3', origin: { source: 'claude', conversation: 'c', message: '3', title: 't' } },
    ];
    assert.deepEqual(estimate(memory, staged, 'append'), { bytes: staged.reduce((n, e) => n + bytes(e.text), 0), tokens: Math.ceil(staged.reduce((n, e) => n + bytes(e.text), 0) / 4), summaries: 6, longLeaves: 2, merges: 3 });
    assert.deepEqual(estimate(memory, staged, 'rebuild'), { bytes: [...memory.entries(), ...staged].reduce((n, e) => n + bytes(e.text), 0),
      tokens: Math.ceil([...memory.entries(), ...staged].reduce((n, e) => n + bytes(e.text), 0) / 4), summaries: 10, longLeaves: 3, merges: 4 });

    // End-to-end previewImport: short message, boundary message pushed over 512 by [IMP <day>], and short conversation note.
    const claude = (uuid: string, role: 'user' | 'assistant', text: string) => ({ type: role, uuid, sessionId: 'c1', cwd: '/app', timestamp: '2026-03-02T10:00:00.000Z',
      message: { role, content: role === 'user' ? text : [{ type: 'text', text }], ...role === 'assistant' && { stop_reason: 'end_turn' } } });
    lines(join(home, '.claude/projects/app/c1.jsonl'), [claude('u1', 'user', exactImp), claude('a1', 'assistant', overByHead)]);
    const { conversations } = await scanLocal('claude', await historyRoots('claude', home));
    const preview = await previewImport(profile, conversations);
    // Appended as [note, exactImp, overByHead] after the built tree, whose compressed lines are the fixture's 7-byte 'summary': the note
    // joins that line and their parent joins the built merge within NODE, so only the pair of 512-byte lines calls the compactor.
    assert.deepEqual([preview.append.longLeaves, preview.append.merges, preview.append.summaries], [1, 1, 6]);
    assert.deepEqual([preview.rebuild.longLeaves, preview.rebuild.merges, preview.rebuild.summaries], [2, 4, 10]);

    // Empty conversation list returns all-zero estimates for both modes.
    const emptyPreview = await previewImport(profile, []);
    assert.deepEqual(emptyPreview.append, { bytes: 0, tokens: 0, summaries: 0, longLeaves: 0, merges: 0 });
    assert.deepEqual(emptyPreview.rebuild, { bytes: 0, tokens: 0, summaries: 0, longLeaves: 0, merges: 0 });

    // Extending a previously imported same-day Claude conversation deduplicates the conversation note, matching prepareImport.
    createProfile('extend');
    const extendProfile = profilePath('extend');
    const firstFile = join(home, '.claude/projects/app/c1.jsonl');
    const initialScan = await scanLocal('claude', await historyRoots('claude', home));
    const extendOld = new Memory(extendProfile, async () => 'summary');
    await extendOld.close();
    const initialSelected = await select(extendOld, initialScan.conversations);
    assert.ok(prepareImport(extendProfile, extendOld, initialSelected.staged, 'append'));
    await runImport(extendProfile, async () => 'summary', AbortSignal.timeout(5000));
    // Re-previewing with nothing new yields all zeroes.
    const skippedPreview = await previewImport(extendProfile, initialScan.conversations);
    assert.deepEqual([skippedPreview.added, skippedPreview.skipped], [0, 2]);
    assert.deepEqual(skippedPreview.append, { bytes: 0, tokens: 0, summaries: 0, longLeaves: 0, merges: 0 });
    assert.deepEqual(skippedPreview.rebuild, { bytes: 0, tokens: 0, summaries: 0, longLeaves: 0, merges: 0 });
    // Now append one new same-day long message to c1: its note matches the existing note's copyKey and is dropped.
    const thirdText = long('same-day follow up');
    lines(firstFile, [claude('u1', 'user', exactImp), claude('a1', 'assistant', overByHead), claude('u2', 'user', thirdText)]);
    const extendedScan = await scanLocal('claude', await historyRoots('claude', home));
    const extendedPreview = await previewImport(extendProfile, extendedScan.conversations);
    // Existing memory had 3 entries (note, u1, a1; 4 tree nodes, 1 merge). Adding u2 without duplicate note -> total 4 (7 nodes, 3 merges).
    assert.deepEqual([extendedPreview.added, extendedPreview.skipped], [1, 2]);
    assert.deepEqual(extendedPreview.append, { bytes: bytes(thirdText), tokens: Math.ceil(bytes(thirdText) / 4), summaries: 3, longLeaves: 1, merges: 2 });
    assert.deepEqual([extendedPreview.rebuild.summaries, extendedPreview.rebuild.longLeaves, extendedPreview.rebuild.merges], [7, 2, 3]);
    const extendMem = await readMemory(memoryDirectory(extendProfile));
    const extendedStaged = await select(extendMem, extendedScan.conversations);
    const stagedJob = prepareImport(extendProfile, extendMem, extendedStaged.staged, 'append');
    assert.equal(stagedJob?.total, 4, 'staged job total matches preview (duplicate note dropped)');

    // Appending a tiny message onto existing unsummarized long entries counts those unbuilt leaves, their bytes/tokens, and merges in append mode.
    createProfile('unbuilt');
    const unbuiltProfile = profilePath('unbuilt');
    const firstUnsummarized = long('first unsummarized'), secondUnsummarized = long('second unsummarized');
    lines(join(unbuiltProfile, 'main/2026-03-01.jsonl'), [
      { i: 0, kind: 'user', text: firstUnsummarized, date: '2026-03-01T00:00:00.000Z' },
      { i: 1, kind: 'talk', text: secondUnsummarized, date: '2026-03-01T00:01:00.000Z' },
    ]);
    const unbuiltMem = await readMemory(unbuiltProfile);
    assert.equal(unbuiltMem.tree.size, 0);
    const tiny = [{ kind: 'user' as const, text: 'hi', date: '2026-03-02T00:00:00.000Z', receipt: 'import:tiny' }];
    const unbuiltBytes = bytes(firstUnsummarized) + bytes(secondUnsummarized) + 2;
    assert.deepEqual(estimate(unbuiltMem, tiny, 'append'), { bytes: unbuiltBytes, tokens: Math.ceil(unbuiltBytes / 4), summaries: 4, longLeaves: 2, merges: 1 });
    assert.deepEqual(estimate(unbuiltMem, tiny, 'rebuild'), { bytes: unbuiltBytes, tokens: Math.ceil(unbuiltBytes / 4), summaries: 4, longLeaves: 2, merges: 1 });

    // claude-memory: each memory file is one note (no extra conversation wrapper note).
    createProfile('mem-only');
    const memRoot = join(home, '.claude/projects/-app/memory');
    mkdirSync(memRoot, { recursive: true });
    const longNote = `---\nname: topic\ndescription: details\ntype: project\n---\n${long('remember this fact')}`;
    writeFileSync(join(memRoot, 'topic.md'), longNote);
    const memScan = await scanClaudeMemories(join(home, '.claude/projects'));
    const memPreview = await previewImport(profilePath('mem-only'), memScan.conversations);
    assert.deepEqual([memPreview.added, memPreview.append.summaries, memPreview.append.longLeaves, memPreview.append.merges], [1, 1, 1, 0]);
  } finally {
    await memory?.close();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('estimate counts the compactor calls Memory makes: short pairs join for free, and a huge message sends at most SOURCE', async () => {
  const dir = temp('oc-import-calls-');
  // A compactor line of NODE bytes, about what a real one writes and what estimate() assumes.
  const calls: Compression[] = [];
  const memory = new Memory(dir, async input => { calls.push(input); return 'x'.repeat(NODE); });
  try {
    const imported = (i: number, text: string): ImportedEntry => ({ kind: i % 2 ? 'talk' : 'user', text, date: new Date(Date.UTC(2026, 2, 1, 0, i)).toISOString(),
      receipt: `import:${i}`, origin: { source: 'claude', conversation: 'c', message: String(i), title: 't' } });
    const short = (from: number, n: number) => Array.from({ length: n }, (_, k) => imported(from + k, `message ${from + k} ${'w'.repeat((from + k) % 40)}`));
    const add = (entries: readonly ImportedEntry[]) => { for (const e of entries) memory.append(e.kind, e.text, e.date, e.receipt, e.origin); return memory.settle(undefined, 'tree'); };
    const counted = (from: number) => ({ longLeaves: calls.slice(from).filter(c => c.part.l === 0).length, merges: calls.slice(from).filter(c => c.part.l > 0).length });

    // 256 short messages: the tree has 255 merges, but the low ones join within NODE bytes and call nothing.
    const first = short(0, 256);
    const fresh = estimate(memory, first, 'append');
    await add(first);
    assert.deepEqual({ longLeaves: fresh.longLeaves, merges: fresh.merges }, counted(0));
    assert.ok(fresh.merges > 0 && fresh.merges < 64, `merges ${fresh.merges}`);
    assert.equal(fresh.summaries, memory.tree.size);

    // Appending onto that built tree, with a long message among short ones, counts from the saved line sizes.
    const before = calls.length, size = memory.tree.size;
    const more = [...short(256, 40), imported(296, long('appended')), ...short(297, 23)];
    const appended = estimate(memory, more, 'append');
    await add(more);
    assert.deepEqual({ longLeaves: appended.longLeaves, merges: appended.merges }, counted(before));
    assert.equal(appended.summaries, memory.tree.size - size);

    // A 2.4 MB paste: the compactor gets at most SOURCE characters of it, and that is what estimate() counts.
    const huge = imported(320, 'y'.repeat(2_400_000));
    const hugeEstimate = estimate(memory, [huge], 'append');
    const sent = calls.length;
    await add([huge]);
    const leaf = calls.slice(sent).find(c => c.part.l === 0);
    assert.ok(leaf && leaf.source.length <= SOURCE);
    assert.ok(hugeEstimate.bytes <= SOURCE && hugeEstimate.bytes > SOURCE - 100, `bytes ${hugeEstimate.bytes}`);
    assert.ok(Math.abs(hugeEstimate.bytes - bytes(leaf.source)) < 100);
    assert.equal(hugeEstimate.tokens, Math.ceil(hugeEstimate.bytes / 4));
  } finally { await memory.close(); removeDir(dir); }
});

test('estimate counts the provider calls of multiline messages, whose lines merges send flattened', async () => {
  const dir = temp('oc-import-crlf-');
  let provided = 0;
  // The real compactor on a stub that answers with a NODE-byte line including the import head: it calls the provider only for a merge whose flattened
  // source passes NODE bytes, though Memory hands it any whose raw source does.
  const compress = createCoreCompressor({ retryable: () => false, model: () => ({
    model: { id: 'compactor', name: 'compactor', api: 'openai-completions', provider: 'host', baseUrl: 'https://invalid.local', reasoning: false,
      input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000 },
    stream: model => {
      provided++;
      const stream = createAssistantMessageEventStream(), message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: '[IMP 2026-03-01] '.padEnd(NODE, 'x') }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      stream.push({ type: 'done', reason: 'stop', message }); stream.end();
      return stream;
    } }) });
  const memory = new Memory(dir, compress);
  try {
    // Short Markdown messages with CRLF paragraph breaks: each break is 4 bytes raw and 1 flattened.
    const staged: ImportedEntry[] = Array.from({ length: 256 }, (_, i) => ({ kind: i % 2 ? 'talk' : 'user',
      text: Array.from({ length: 8 + i % 12 }, (_, k) => `p${k}`).join('\r\n\r\n'), date: new Date(Date.UTC(2026, 2, 1, 0, i)).toISOString(),
      receipt: `import:${i}`, origin: { source: 'claude', conversation: 'c', message: String(i), title: 't' } }));
    const predicted = estimate(memory, staged, 'append');
    for (const e of staged) memory.append(e.kind, e.text, e.date, e.receipt, e.origin);
    await memory.settle(undefined, 'tree');
    assert.equal(predicted.longLeaves, 0);
    assert.equal(predicted.merges, provided);
    assert.ok(provided > 0 && provided < 127, `provider calls ${provided}`);
  } finally { await memory.close(); removeDir(dir); }
});

test('parseSelection accepts valid model, strips extra keys, and rejects invalid model', () => {
  const base = { mode: 'append', conversations: [{ source: 'claude', id: '1', file: '/tmp/1.jsonl', title: 't', project: '/app', date: '2026-03-01T00:00:00.000Z', size: 10 }] };
  const without = parseSelection(JSON.stringify(base));
  assert.equal('model' in without, false);

  const valid = parseSelection(JSON.stringify({ ...base, model: { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low', extra: 'dropped' } }));
  assert.deepEqual(valid.model, { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low' });

  for (const bad of [null, 'anthropic/claude', {}, { provider: '', model: 'm', thinking: 'off' }, { provider: 'p', model: '', thinking: 'off' },
    { provider: 'p', model: 'm', thinking: 'huge' }, { provider: 1, model: 'm', thinking: 'off' }]) {
    assert.throws(() => parseSelection(JSON.stringify({ ...base, model: bad })), /Invalid import selection/);
  }
});

test('prepareImport, pendingImport, readImport and completion persist and expose the import model override', async () => {
  const dir = temp('oc-import-model-job-'), old = new Memory(dir, async () => 'summary');
  try {
    await old.close();
    const override: ModelChoice = { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low' };
    const job = prepareImport(dir, old, [{ kind: 'user', text: 'hello', date: '2026-01-01T00:00:00.000Z', receipt: 'import:one' }], 'append', 0,
      { ...override, extra: 'ignored' } as ModelChoice);
    assert.ok(job);
    assert.deepEqual(job.model, override);
    assert.deepEqual(pendingImport(dir)?.model, override);

    // Never-run paused status exposes model.
    const neverRun = await readImport(dir);
    assert.equal(neverRun.state, 'paused');
    assert.deepEqual(neverRun.model, override);

    // Status-file-backed running/paused/failed status exposes model.
    writeFileSync(join(dir, 'imports', 'status.json'), JSON.stringify({ id: job.id, state: 'paused', pid: process.pid, messages: 0, summaries: 0 }));
    const withStatus = await readImport(dir);
    assert.deepEqual(withStatus.state !== 'idle' && withStatus.model, override);

    // Corrupted model in pending.json is refused.
    const pendingPath = join(dir, 'imports', 'pending.json');
    const validRaw = readFileSync(pendingPath, 'utf8');
    writeFileSync(pendingPath, JSON.stringify({ ...job, model: { provider: '', model: 'm', thinking: 'off' } }));
    assert.throws(() => pendingImport(dir), /Invalid import journal/);
    writeFileSync(pendingPath, validRaw);

    // Completion writes model into imports/<id>.json.
    await runImport(dir, async () => 'summary', AbortSignal.timeout(5000));
    assert.equal((await readImport(dir)).state, 'idle');
    const saved = JSON.parse(readFileSync(join(dir, 'imports', `${job.id}.json`), 'utf8')) as { model?: ModelChoice };
    assert.deepEqual(saved.model, override);
  } finally { await old.close(); removeDir(dir); }
});

test('a pending import reads paused with its last numbers once its Pi is gone, and running while that Pi holds the profile', async () => {
  const dir = temp('oc-import-status-'), old = new Memory(dir, async () => 'summary');
  try {
    await old.close();
    const job = prepareImport(dir, old, [{ kind: 'user', text: 'hello', date: '2026-01-01T00:00:00.000Z', receipt: 'import:one' }], 'append');
    assert.ok(job);
    assert.equal((await readImport(dir)).state, 'paused', 'staged but never run');
    writeFileSync(join(dir, 'imports', 'status.json'), JSON.stringify({ id: job.id, state: 'running', pid: process.pid, messages: 1, summaries: 0, error: 'rate limited' }));
    assert.deepEqual(await readImport(dir), { state: 'paused', mode: 'append', created: job.created, added: 1, skipped: 0, messages: 1, total: 1, summaries: 0, error: 'rate limited' });
    const unlock = await lockProfile(dir, describeOwner({ profile: 'fixture', pid: process.pid, host: 'here', cwd: dir }));
    try { assert.equal((await readImport(dir)).state, 'running'); } finally { await unlock(); }
    // A run that can't start says why, for an app that only polls.
    rmSync(join(dir, job.target, 'staged.jsonl'));
    await assert.rejects(runImport(dir, async () => 'summary', AbortSignal.timeout(5000)), /staging data is missing/);
    const failed = await readImport(dir);
    assert.deepEqual(failed.state !== 'idle' && [failed.state, failed.error], ['failed', 'Import staging data is missing; original memory remains intact.']);
  } finally { await old.close(); removeDir(dir); }
});

test('an app starts, pauses, resumes and discards an import in the Pi that owns the profile', async () => {
  const dir = temp('oc-import-app-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  // The compactor holds its summaries until the test opens the gate, so the import is still running when it is paused.
  let open = false;
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(m, context, options) {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'summary' }], api: m.api, provider: m.provider, model: m.id,
        timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      void (async () => {
        if (context.messages.some(x => x.role === 'system' && x.content === COMPACT)) while (!open && !options?.signal?.aborted) await sleep(10);
        if (options?.signal?.aborted) stream.push({ type: 'error', reason: 'aborted', error: { ...message, stopReason: 'aborted' } });
        else stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  const quit = async () => { if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); session = undefined; } };
  const settled = async (state: ImportStatus['state']) => {
    for (let i = 0; i < 500; i++) { const now = await readImport(profile); if (now.state === state) return now; await sleep(20); }
    throw new Error(`import never became ${state}`);
  };
  const profile = join(dir, 'optchat', 'profiles', 'fixture');
  try {
    histories(home); createProfile('fixture');
    assert.equal(profilePath('fixture'), profile);
    const fixture = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profile, { ...loadConfig(profile), compactor: fixture, subagent: fixture });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    const opened = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager })).session;
    session = opened;
    // As Pi's new session after an import: the profile closes and opens again, on the memory the import switched to.
    const newSession = async () => {
      await opened.extensionRunner.emit({ type: 'session_shutdown', reason: 'new' });
      await opened.extensionRunner.emit({ type: 'session_start', reason: 'new' });
      return { cancelled: false };
    };
    const cancelled = async () => ({ cancelled: false });
    await opened.bindExtensions({ uiContext: opened.extensionRunner.getUIContext(), mode: 'tui',
      commandContextActions: { waitForIdle: async () => {}, newSession, fork: cancelled, navigateTree: cancelled, switchSession: cancelled, reload: async () => {} } });

    const conversations: Conversation[] = await scanned(home);
    // The same remote conversation on two machines: the first one supplied wins, and resume needs no picks file.
    const entries = join(dir, 'picks.jsonl');
    const remote = async (project: string) => (await readConversation({ ...conversations[1], project })).entries;
    lines(entries, [...await remote('devbox:/app'), ...await remote('lab:/app')]);
    const started = await startImport(profile, { conversations: [conversations[0]], entries, mode: 'append', model: fixture });
    rmSync(entries);
    // Two messages and a note for each conversation.
    assert.deepEqual(started.state === 'running' && [started.added, started.total, started.skipped, started.mode, started.model], [6, 6, 2, 'append', fixture]);
    await assert.rejects(startImport(profile, { conversations, mode: 'append' }), /already open/);

    const paused = await controlImport(profile, 'pause');
    assert.equal(paused.state, 'paused');
    assert.deepEqual(await readImport(profile), paused);

    // Right after the pause: the owner is still opening its new session, which the request waits for.
    open = true;
    await controlImport(profile, 'resume');
    const done = await settled('idle');
    assert.deepEqual(done.state === 'idle' && done.last && [done.last.added, done.last.mode], [6, 'append']);
    // One run, two sources, in date order: Codex's conversation started a day earlier.
    const memory = await readMemory(memoryDirectory(profile));
    assert.match(memory.entries()[0].text, /in devbox:\/app,/);
    assert.deepEqual(memory.entries().map(e => [e.origin?.source, e.kind]),
      [['codex', 'note'], ['codex', 'user'], ['codex', 'talk'], ['claude', 'note'], ['claude', 'user'], ['claude', 'talk']]);
    await assert.rejects(startImport(profile, { conversations, mode: 'append' }), /Nothing new to import \(4 messages already present\)/);

    // A pending import outlives its Pi: it reads paused, and an app discards it without one.
    open = false;
    lines(join(home, '.claude/projects/app/claude-2.jsonl'), [{ type: 'user', uuid: 'u2', sessionId: 'claude-2', cwd: '/app', timestamp: '2026-03-03T10:00:00.000Z', message: { role: 'user', content: long('later') } }]);
    // Claude's first conversation is in memory already: its two messages count as skipped.
    const claude = (await scanned(home)).filter(c => c.source === 'claude');
    const again = await startImport(profile, { conversations: claude, mode: 'append' });
    assert.deepEqual(again.state === 'running' && [again.added, again.skipped], [2, 2]);
    await quit();
    assert.equal((await readImport(profile)).state, 'paused');
    const discarded = await controlImport(profile, 'discard');
    assert.deepEqual(discarded.state === 'idle' && discarded.last?.added, 6, 'back to idle, the earlier import still the last one');
    assert.equal((await readMemory(memoryDirectory(profile))).root.length, 6);
  } finally {
    open = true; await quit();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('startImport fails closed against an older owner for entries or model, while plain import-start still works', async () => {
  const dir = temp('oc-import-old-owner-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  const received: { action: string; text?: string }[] = [];
  let server: ReturnType<typeof createServer> | undefined;
  try {
    histories(home); createProfile('fixture');
    const profile = profilePath('fixture');
    const conversations = await scanned(home);
    // Simulate a 0.12.9 owner: accepts `import-start`, destroys the socket on any unknown action (like `import-start-model`).
    server = createServer(socket => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        buf += chunk;
        for (let nl: number; (nl = buf.indexOf('\n')) >= 0;) {
          const frame = JSON.parse(buf.slice(0, nl)) as { id: number; action: string; text?: string };
          buf = buf.slice(nl + 1);
          if (frame.action !== 'import-start') { socket.destroy(); return; }
          received.push({ action: frame.action, text: frame.text });
          socket.write(JSON.stringify({ kind: 'reply', id: frame.id }) + '\n');
        }
      });
    });
    await new Promise<void>(resolve => server!.listen(profileSocket(profile, 'windows'), resolve));

    const override: ModelChoice = { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low' };
    await assert.rejects(startImport(profile, { conversations, mode: 'append', model: override }),
      /older pi-optchat that does not support per-import model overrides/);
    for (const model of [undefined, override]) {
      await assert.rejects(startImport(profile, { conversations, mode: 'append', entries: join(dir, 'picks.jsonl'), model }),
        /older pi-optchat that does not support pre-parsed import entries/);
    }
    assert.equal(received.length, 0, 'older owner never receives import-start for options it would ignore');
    assert.equal((await readImport(profile)).state, 'idle');

    // Without `model`, startImport still sends plain `import-start` for backwards compatibility.
    await startImport(profile, { conversations, mode: 'append' });
    assert.equal(received.length, 1);
    assert.equal(received[0].action, 'import-start');
    assert.equal('model' in (JSON.parse(received[0].text ?? '{}') as Record<string, unknown>), false);
  } finally {
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('resuming an import with a saved model override fails closed against an older owner, while one without stays on import-resume', async () => {
  const dir = temp('oc-import-old-resume-'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  const received: string[] = [];
  let server: ReturnType<typeof createServer> | undefined;
  try {
    createProfile('fixture');
    const profile = profilePath('fixture');
    // Simulate a 0.12.9 owner: it resumes on `import-resume` (with its own compactor), and destroys the socket on an unknown action.
    server = createServer(socket => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        buf += chunk;
        for (let nl: number; (nl = buf.indexOf('\n')) >= 0;) {
          const frame = JSON.parse(buf.slice(0, nl)) as { id: number; action: string };
          buf = buf.slice(nl + 1);
          if (frame.action !== 'import-resume') { socket.destroy(); return; }
          received.push(frame.action);
          socket.write(JSON.stringify({ kind: 'reply', id: frame.id }) + '\n');
        }
      });
    });
    await new Promise<void>(resolve => server!.listen(profileSocket(profile, 'windows'), resolve));
    const old = new Memory(profile, async () => 'summary');
    await old.close();
    const entries = [{ kind: 'user' as const, text: 'hello', date: '2026-01-01T00:00:00.000Z', receipt: 'import:one' }];

    const override: ModelChoice = { provider: 'anthropic', model: 'claude-haiku-4-5', thinking: 'low' };
    assert.ok(prepareImport(profile, old, entries, 'append', 0, override));
    await assert.rejects(controlImport(profile, 'resume'), /closed the connection before resuming the import\. It may run an older pi-optchat/);
    assert.deepEqual(received, [], 'older owner never receives import-resume for a job with a model override');
    const paused = await readImport(profile);
    assert.deepEqual(paused.state === 'paused' && paused.model, override);

    discardImport(profile);
    assert.ok(prepareImport(profile, old, entries, 'append'));
    assert.equal((await controlImport(profile, 'resume')).state, 'paused');
    assert.deepEqual(received, ['import-resume']);
  } finally {
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('an import started with a model override uses it across pause and resume, ignores compactor changes while paused, and revalidates before resuming', async () => {
  const dir = temp('oc-import-model-app-'), home = join(dir, 'home'), oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'optchat');
  let open = false;
  const calls: { model: string; reasoning: unknown }[] = [];
  const createRuntime = async (includeOverride: boolean) => {
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
      models: [
        { id: 'default-compactor', name: 'Default', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 },
        { id: 'other-compactor', name: 'Other', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 },
        ...includeOverride ? [{ id: 'import-override', name: 'Override', reasoning: true, thinkingLevelMap: { off: null, low: 'low' }, input: ['text'] as ('text' | 'image')[], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }] : [],
      ],
      streamSimple(m, context, options) {
        const stream = createAssistantMessageEventStream();
        const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'summary' }], api: m.api, provider: m.provider, model: m.id,
          timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
        const isCompact = context.messages.some(x => x.role === 'system' && x.content === COMPACT);
        if (isCompact) calls.push({ model: m.id, reasoning: options?.reasoning });
        void (async () => {
          if (isCompact) while (!open && !options?.signal?.aborted) await sleep(10);
          if (options?.signal?.aborted) stream.push({ type: 'error', reason: 'aborted', error: { ...message, stopReason: 'aborted' } });
          else stream.push({ type: 'done', reason: 'stop', message });
          stream.end();
        })();
        return stream;
      },
    });
    return runtime;
  };
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  let reopens = 0;
  const quit = async () => { if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); session = undefined; } };
  const openSession = async (includeOverride: boolean) => {
    await quit();
    const runtime = await createRuntime(includeOverride);
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    const opened = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'default-compactor'), resourceLoader: loader, settingsManager, sessionManager: manager })).session;
    session = opened;
    const newSession = async () => {
      await opened.extensionRunner.emit({ type: 'session_shutdown', reason: 'new' });
      await opened.extensionRunner.emit({ type: 'session_start', reason: 'new' });
      reopens++;
      return { cancelled: false };
    };
    const cancelled = async () => ({ cancelled: false });
    await opened.bindExtensions({ uiContext: opened.extensionRunner.getUIContext(), mode: 'tui',
      commandContextActions: { waitForIdle: async () => {}, newSession, fork: cancelled, navigateTree: cancelled, switchSession: cancelled, reload: async () => {} } });
  };
  const wait = async (predicate: () => Promise<boolean> | boolean, label: string) => {
    for (let i = 0; i < 500; i++) { if (await predicate()) return; await sleep(20); }
    throw new Error(`timed out waiting for ${label}`);
  };
  const profile = join(dir, 'optchat', 'profiles', 'fixture');
  try {
    histories(home); createProfile('fixture');
    const defaultCompactor: ModelChoice = { provider: 'fixture', model: 'default-compactor', thinking: 'off' };
    const otherCompactor: ModelChoice = { provider: 'fixture', model: 'other-compactor', thinking: 'off' };
    const override: ModelChoice = { provider: 'fixture', model: 'import-override', thinking: 'low' };
    saveConfig(profile, { ...loadConfig(profile), compactor: defaultCompactor, subagent: defaultCompactor });
    await openSession(true);

    const conversations: Conversation[] = await scanned(home);
    // An unoffered model or thinking level is refused before staging anything.
    await assert.rejects(startImport(profile, { conversations, mode: 'append', model: { provider: 'fixture', model: 'missing', thinking: 'off' } }), /not offered by this Pi/);
    await assert.rejects(startImport(profile, { conversations, mode: 'append', model: { provider: 'fixture', model: 'default-compactor', thinking: 'high' } }), /not offered by this Pi/);
    assert.equal((await readImport(profile)).state, 'idle');

    const started = await startImport(profile, { conversations, mode: 'append', model: override });
    assert.equal(started.state, 'running');
    assert.deepEqual(started.model, override);
    await wait(() => calls.length > 0, 'compactor call before pause');
    const callsBeforePause = calls.length;

    const paused = await controlImport(profile, 'pause');
    assert.equal(paused.state, 'paused');
    assert.deepEqual(paused.model, override);
    await wait(() => reopens === 1, 'session reopen after pause');

    // Change config.compactor while paused, and remove the saved override model: resume must reject cleanly and leave the job paused.
    await quit();
    saveConfig(profile, { ...loadConfig(profile), compactor: otherCompactor });
    await openSession(false);
    await assert.rejects(controlImport(profile, 'resume'), /import model: fixture\/import-override with thinking low is not offered by this Pi/);
    const stillPaused = await readImport(profile);
    assert.equal(stillPaused.state, 'paused');
    assert.deepEqual(stillPaused.model, override);

    // Once the override model is available again, resume completes on it even though config.compactor is now other-compactor.
    await openSession(true);
    open = true;
    await controlImport(profile, 'resume');
    await wait(async () => (await readImport(profile)).state === 'idle', 'import completion');

    assert.ok(calls.length > callsBeforePause, 'resumed import made further compactor calls');
    assert.ok(calls.every(c => c.model === 'import-override' && c.reasoning === 'low'), `expected every call to use override, got ${JSON.stringify(calls)}`);
    assert.deepEqual(loadConfig(profile).compactor, otherCompactor, 'profile compactor config stayed untouched');
    const completedFiles = readdirSync(join(profile, 'imports')).filter(f => /^[a-f0-9-]{36}\.json$/.test(f));
    assert.equal(completedFiles.length, 1);
    const completed = JSON.parse(readFileSync(join(profile, 'imports', completedFiles[0]), 'utf8')) as { model?: ModelChoice };
    assert.deepEqual(completed.model, override);
  } finally {
    open = true; await quit();
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});
