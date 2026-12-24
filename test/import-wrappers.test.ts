import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { planImport } from '../src/core/import.ts';
import { select } from '../src/import/plan.ts';
import { copyKeys } from '../src/import/sources.ts';
import { deduplicate } from '../src/import/job.ts';
import { parseImportedEntry, readConversation, readMemory, scanLocal } from '../src/files.ts';
import { removeDir } from './support.ts';

const user = (uuid: string, content: unknown, kind?: string) => ({ type: 'user', uuid,
  origin: kind ? { kind } : undefined, message: { role: 'user', content } });
const receipt = (...fields: string[]) => `import:${createHash('sha256').update(JSON.stringify(fields)).digest('hex')}`;
async function transcript(t: TestContext, rows: unknown[], id = 'fixture', source: 'claude' | 'codex' = 'claude') {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-transcript-'));
  t.after(() => removeDir(dir));
  writeFileSync(join(dir, id + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const { conversations: [c] } = await scanLocal(source, [dir]);
  const { entries, warnings } = await readConversation(c);
  assert.deepEqual(warnings, []);
  return { dir, conversation: c, title: c.title, entries, turns: entries.map(e => [e.kind, e.text]) };
}

test('Claude notifications keep the report as work and the raw user receipt, not the picker title', async t => {
  const xml = '<task-notification><task-id> abc </task-id><output-file>ignored</output-file><summary> Finished </summary><result>\nAll green\n</result></task-notification>';
  const { entries, title, turns } = await transcript(t, [
    user('a', [{ type: 'text', text: xml }], 'task-notification'), user('b', 'Plain report', 'task-notification'),
    user('c', '<task-notification>Older report</task-notification>'), user('d', 'Background command "build" completed (exit code 0)'),
    user('empty', '<task-notification>Report<summary>\n</summary><result>  </result></task-notification>'),
    user('e', 'From another agent', 'peer'), user('f', '/compact'), user('g', '/compact keep IDs', 'human'),
  ]);
  assert.equal(title, '/compact keep IDs');
  assert.deepEqual(turns, [['work', '[abc] Finished\n\nAll green'], ['work', 'Plain report'], ['work', 'Older report'],
    ['work', 'Background command "build" completed (exit code 0)'], ['work', 'Report<summary>\n</summary><result>  </result>'],
    ['work', 'From another agent'], ['user', '/compact keep IDs']]);
  assert.equal(entries[0].receipt, receipt('claude', 'fixture', 'a:0', 'user', xml));
});

// Minimized from T3 Code 0.1.16 / Claude Code 2.1.348 transcripts.
const cli = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
const agent = '[T3 Code: the agent in T3 thread "mcp:f2e9" sent this message, not the user.]';
const scheduled = '[T3 Code: scheduled task "nightly" sent this prompt, not the user typing in this chat.]';
const side = 'You are in a side chat beside the main thread. The main thread may still be running in the same worktree.\n\nUser message:\nis it blue?';

test('T3 agent and scheduled senders are work; tools include CLI prompts and restarted steers can resume with a user', async t => {
  const linked = agent.replace(' sent', ' on linked environment "lab" sent');
  const report = 'Delegated task node:delegated-task:123 (Local fixture) in child thread thread:123 [completed]:\nOK';
  const { turns, title } = await transcript(t, [agent + '\n\nCheck', linked + '\n\nAlso check', scheduled + '\n\nDaily', report,
    'Delegated tasks node:1, node:2 reached terminal states.', 'Continue where you left off.', 'Continue from where you left off.',
    'Background task completed.', 'Continue where you left off. Your last turn was cut short, so a command may have finished.',
    'Context handoff (summary):\nreplayed context', cli + '\n\nRequest', agent + '\n\nSteer\n\nUser message:\n' + cli + '\n\nNew direction',
    'Note: the T3 server restarted, and this background work was cancelled.\n\nUser message:\nResume',
    'Continue where you left off. Focus on docs.', 'Daily', 'Daily', 'Daily'].map((s, i) => user(String(i), s)));
  assert.equal(title, 'Request');
  assert.deepEqual(turns, [['work', 'Check'], ['work', 'Also check'], ['work', 'Daily'], ['work', report],
    ['work', 'Delegated tasks node:1, node:2 reached terminal states.'], ['user', 'Request'], ['user', 'New direction'],
    ['user', 'Resume'], ['user', 'Continue where you left off. Focus on docs.'], ['user', 'Daily'], ['user', 'Daily'], ['user', 'Daily']]);
});

test('a restarted T3 steer stays work when Ultrathink precedes its sender note', async t => {
  const restart = 'Note: the T3 server restarted, and work stopped.\n\nUser message:\nUltrathink:\n';
  const { turns } = await transcript(t, [user('a', restart + agent + '\n\nSteer it')]);
  assert.deepEqual(turns, [['work', 'Steer it']]);
});

test('Codex MCP state before an agent or handoff does not change the sender or picker title', async t => {
  const state = '<external_mcp_app_a updated_at="today">noise</external_mcp_app_a>';
  const row = (...texts: string[]) => ({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: texts.map(text => ({ type: 'input_text', text })) } });
  const { turns, title } = await transcript(t, [
    row(state, agent + '\n\nCheck'), row(state + '\n\nContext handoff (summary):\nOlder turns\n\nUser message:\nAsk'),
  ], 'session', 'codex');
  assert.equal(title, 'Ask');
  assert.deepEqual(turns, [['work', 'Check'], ['user', 'Ask']]);
});

test('T3 keeps quotes, user comments and attachments after citations, not expanded context or replayed Codex messages', async t => {
  const cited = `Ultrathink:\nOne [assistant-quote-1] then [assistant-quote-2]\n\n<assistant_citations>
The following citations refer to earlier assistant responses.
[{"id":"assistant-quote-1","citation":{"text":"OK","comment":"why \\u0026 how?"}},{"id":"assistant-quote-2","citation":{"text":"Done","comment":null}}]
</assistant_citations>\n\n<t3_context version="1">
<context kind="terminal" id="1">noise</context>
<context kind="review-comment" id="2">file: a.ts
comment:
  Fix this
  please
diff:
  noise</context>
</t3_context>\n\n[Attached file "a.ts" is saved at: /tmp/a.ts]`;
  const broken = '[assistant-quote-1]\n\n<assistant_citations>[invalid]</assistant_citations>';
  const row = (id: string, text: string, role = 'user') => ({ type: 'response_item', payload: { id, type: 'message', role, content: [{ type: 'input_text', text }] } });
  const { title, entries, turns } = await transcript(t, [row('h', 'Context handoff (fork_delta_summary):\nOld'),
    row('u', '[Historical user; message; thread=t; item=i; status=done]\nOld question'),
    row('a', '[Historical assistant; message; thread=t; item=j; status=done]\nOld answer', 'assistant'),
    row('s', scheduled + '\n\nRun'), row('c', cited), row('m', broken),
    row('q', 'Why? [Assistant quote](t3-citation://v1/env/t/m?text=a+b&comment=x%26y)'),
    row('r', 'Context handoff (summary):\nOld\n\nUser message:\nNow'),
    row('v', '<preview_annotation>\nComment: First line\nSecond line\nTargets: 2 buttons\n</preview_annotation>')], 'session', 'codex');
  assert.match(title, /^One On “OK”: why & how\? then “Done”/);
  assert.equal(entries[1].receipt, receipt('codex', 'session', 'c', 'user', cited));
  assert.deepEqual(turns, [['work', 'Run'], ['user', 'One On “OK”: why & how? then “Done”\n\nFix this\nplease\n\n[Attached file "a.ts" is saved at: /tmp/a.ts]'],
    ['user', broken], ['user', 'Why? On “a b”: x&y'], ['user', 'Now'], ['user', 'First line\nSecond line']]);
});

test('Claude side chats deduplicate nested copies in either order, retaining separate image blocks and the fork’s own title', async t => {
  const message = (id: string, parent?: string) => ({ ...user(id, [{ type: 'image' }, { type: 'image' }, { type: 'text', text: 'Hello' }]),
    forkedFrom: parent ? { sessionId: 'parent', messageUuid: parent } : undefined });
  const original = await transcript(t, [message('a')], 'root');
  const fork = await transcript(t, [message('b', 'a'), ...Array(60).fill({ type: 'file-history-snapshot' }), user('side', [{ type: 'text', text: '<external_mcp_app_123 updated_at="today">noise</external_mcp_app_123>' },
    { type: 'text', text: side + '\n\n<terminal_context>noise</terminal_context>' }])], 'fork');
  const nested = await transcript(t, [message('c', 'b')], 'nested');
  assert.equal(fork.title, 'is it blue?');
  const remote = nested.entries.map(e => parseImportedEntry(e)!);
  const withoutRoot = deduplicate([], [...remote, ...fork.entries]);
  assert.deepEqual(withoutRoot.added, fork.entries);
  assert.equal(deduplicate(withoutRoot.added.map((e, i) => ({ ...e, i })), original.entries).added.length, 0);
  const together = deduplicate([], [...remote, ...fork.entries, ...original.entries]);
  assert.equal(together.skipped, 6);
  assert.deepEqual(together.added.map(e => e.origin?.message), ['side:1', 'a:0', 'a:1', 'a:2']);
  assert.deepEqual(deduplicate([], fork.entries).added.map(e => e.text), [...original.entries.map(e => e.text), 'is it blue?']);
  assert.equal(deduplicate(fork.entries.map((e, i) => ({ ...e, i })), [...original.entries, ...remote]).added.length, 0);
});

test('an imported fork link is a string and unknown remote origin fields stay out of memory', async t => {
  const { entries: [entry] } = await transcript(t, [{ ...user('b', 'hello'), forkedFrom: { messageUuid: 'a' } }]);
  const parse = (forkedFrom: unknown) => parseImportedEntry({ ...entry, origin: { ...entry.origin, forkedFrom, extra: true } });
  assert.equal(parse(42), undefined);
  assert.deepEqual(parse('a'), entry);
});

test('a local fork and remote parent keep their own messages and notes through selection and planning', async t => {
  const fork = await transcript(t, [{ ...user('b', 'original'), forkedFrom: { messageUuid: 'a' } }, user('q', side)], 'local');
  const parent = await transcript(t, [user('a', 'original')], 'remote');
  const memory = await readMemory(join(fork.dir, 'memory'));
  const { staged, added, skipped } = await select(memory, [fork.conversation], undefined, {
    parsed: { entries: parent.entries, conversations: 1, warnings: [] },
  });
  assert.deepEqual([added, skipped], [2, 1]);
  const existing = memory.entries();
  const plan = planImport(existing, staged, 'append', copyKeys(existing, staged).key);
  assert.deepEqual(plan?.entries.map(e => [e.origin?.conversation, e.kind, e.origin?.message]), [
    ['local', 'note', 'conversation'], ['local', 'user', 'q'], ['remote', 'note', 'conversation'], ['remote', 'user', 'a'],
  ]);
});
