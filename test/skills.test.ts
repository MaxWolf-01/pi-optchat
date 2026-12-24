import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type SlashCommandInfo } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { expandSkills, parseSkillBlocks, scanSkillTokens } from '../src/skills.ts';
import { Inbox } from '../src/inbox.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { COMPACT } from '../src/core/prompts.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

function skillDir(root: string, name: string, body: string): SlashCommandInfo {
  const baseDir = join(root, name);
  const filePath = join(baseDir, 'SKILL.md');
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(filePath, `---\nname: ${name}\ndescription: ${name} skill.\n---\n\n${body}\n`);
  return {
    name: `skill:${name}`,
    description: `${name} skill.`,
    source: 'skill',
    sourceInfo: { path: filePath, source: 'local', scope: 'user', origin: 'top-level', baseDir },
  };
}

const answer = (text: string): AssistantMessage => ({
  role: 'assistant', content: [{ type: 'text', text }],
  api: 'openai-completions', provider: 'fixture', model: 'fixture',
  timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage(),
});

test('scanSkillTokens finds unique skill tokens outside code spans and respects trailing punctuation', () => {
  assert.deepEqual(
    scanSkillTokens('Use /skill:alpha, then /skill:beta-2. Also (/skill:gamma)? and /skill:alpha again.'),
    ['alpha', 'beta-2'],
    '(/skill:gamma) has no whitespace before /skill: so it is not matched',
  );
  assert.deepEqual(
    scanSkillTokens('Start with /skill:one and\n/skill:two-3; ignore `/skill:inline` and ``/skill:double``.'),
    ['one', 'two-3'],
  );
  assert.deepEqual(
    scanSkillTokens('```ts\n/skill:fenced\n```\n~~~sh\n/skill:tilde\n~~~\nRun /skill:real!'),
    ['real'],
  );
  // Multiline fenced blocks (``` and ~~~): line 2+ inside the fence stays skipped and prose after the closing fence is still scanned.
  assert.deepEqual(
    scanSkillTokens('```ts\nconst a = 1;\n/skill:line2\n/skill:line3\n```\nAfter /skill:outside.'),
    ['outside'],
  );
  assert.deepEqual(
    scanSkillTokens('~~~\nline 1\n/skill:tilde2\n~~~\nThen /skill:after-tilde.'),
    ['after-tilde'],
  );
  // 4-backtick outer fence is not closed by an inner 3-backtick line.
  assert.deepEqual(
    scanSkillTokens('````md\n```\n/skill:nested\n```\n````\nNow /skill:outer.'),
    ['outer'],
  );
  // Unclosed fence swallows to EOF; single-line triple-backtick span and double-backtick containing single backtick stay inline.
  assert.deepEqual(scanSkillTokens('```ts\nline 1\n/skill:unclosed\n/skill:still-in'), []);
  assert.deepEqual(scanSkillTokens('```/skill:inline-triple``` and /skill:after-triple'), ['after-triple']);
  assert.deepEqual(scanSkillTokens('``/skill:a ` /skill:b`` and /skill:c'), ['c']);
  // Multiline inline backtick spans within a paragraph are skipped; blank lines interrupt them, and closing backtick on a new line (column 0 or indented) still closes.
  assert.deepEqual(scanSkillTokens('see `example\n /skill:sol-loop end` and /skill:real'), ['real']);
  assert.deepEqual(scanSkillTokens('see `foo\n /skill:sol-loop\n` and /skill:col0'), ['col0']);
  assert.deepEqual(scanSkillTokens('see `foo\n` /skill:col0-short `bar`'), ['col0-short']);
  assert.deepEqual(scanSkillTokens('see `foo\n/skill:inside\n ` and /skill:after'), ['after']);
  assert.deepEqual(scanSkillTokens('see `foo\n/skill:inside\n\t` and /skill:after-tab'), ['after-tab']);
  assert.deepEqual(scanSkillTokens('unclosed `start\n\nnext /skill:next-para` and /skill:more'), ['next-para', 'more']);
  assert.deepEqual(scanSkillTokens('unclosed `start\n \nnext /skill:space-blank`'), ['space-blank']);
  // Inline backtick span never crosses into a fenced code block interrupting the paragraph.
  assert.deepEqual(scanSkillTokens('foo `bar\n```ts\n/skill:fenced\n```\nbaz` /skill:after-fence'), ['after-fence']);
  assert.deepEqual(scanSkillTokens('path/skill:nope foo/skill:nope /skill:BadCase /skill:a_b'), []);
  assert.deepEqual(scanSkillTokens('<cite zoom="1">quote</cite>\n\nPlease use /skill:review on this.'), ['review']);
  assert.deepEqual(
    scanSkillTokens('<cite zoom="1">earlier /skill:quoted here</cite>\n<comment>about /skill:commented</comment>\n\nRun /skill:real.'),
    ['real'],
    'quoted /skill: tokens inside leading <cite> and <comment> blocks are skipped',
  );
  assert.deepEqual(
    scanSkillTokens('<cite zoom="1">/skill:quoted</cite>\n\nNo skills in prose.'),
    [],
  );
  assert.deepEqual(
    scanSkillTokens('<cite zoom="1"/>\n\n/skill:after-self-closing works.'),
    ['after-self-closing'],
  );
});

test('expandSkills leaves single leading /skill:name to Pi native expansion unless expandLeading is set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-skills-unit-'));
  try {
    const alpha = skillDir(dir, 'alpha', 'ALPHA_BODY');
    const beta = skillDir(dir, 'beta', 'BETA_BODY');
    const cmds = [alpha, beta];

    assert.equal(expandSkills('/skill:alpha', cmds), undefined);
    assert.equal(expandSkills('/skill:alpha do the thing', cmds), undefined);
    // Repeated same skill in the same message IS expanded by us so the inline token stays intact.
    const repeated = expandSkills('/skill:alpha and /skill:alpha', cmds);
    assert.ok(repeated);
    assert.equal(parseSkillBlocks(repeated)?.names.length, 1);
    assert.equal(parseSkillBlocks(repeated)?.body, '/skill:alpha and /skill:alpha');

    // Leading skill followed by punctuation (e.g. `/skill:alpha, do X`): Pi would look up "alpha," and miss it, so we expand it.
    const punctuated = expandSkills('/skill:alpha, do X', cmds);
    assert.ok(punctuated);
    assert.deepEqual(parseSkillBlocks(punctuated), { names: ['alpha'], body: '/skill:alpha, do X' });

    // Unknown skill is ignored; known mid-message skill still expands.
    assert.equal(expandSkills('try /skill:unknown here', cmds), undefined);
    const mixedUnknown = expandSkills('/skill:unknown and /skill:beta.', cmds);
    assert.ok(mixedUnknown);
    assert.deepEqual(parseSkillBlocks(mixedUnknown), { names: ['beta'], body: '/skill:unknown and /skill:beta.' });

    // Single leading with expandLeading produces Pi's exact format.
    const forced = expandSkills('/skill:alpha  do the thing ', cmds, { expandLeading: true });
    assert.equal(
      forced,
      `<skill name="alpha" location="${alpha.sourceInfo.path}">\nReferences are relative to ${alpha.sourceInfo.baseDir}.\n\nALPHA_BODY\n</skill>\n\ndo the thing`,
    );

    // Already-expanded output is idempotent (not re-expanded).
    assert.equal(expandSkills(punctuated, cmds), undefined);
    // Multiline inline code spans within a paragraph never trigger expansion.
    assert.equal(expandSkills('see `example\n /skill:alpha end`', cmds), undefined);

    // Leading registered prompt templates are left untouched so Pi expands them.
    const planTemplate: SlashCommandInfo = {
      name: 'plan',
      description: 'Plan template.',
      source: 'prompt',
      sourceInfo: { path: join(dir, 'plan.md'), source: 'local', scope: 'user', origin: 'top-level' },
    };
    assert.equal(expandSkills('/plan use /skill:alpha', [...cmds, planTemplate]), undefined);
    assert.equal(expandSkills('/plan\nuse /skill:alpha', [...cmds, planTemplate]), undefined);
    assert.ok(expandSkills('/plan-other use /skill:alpha', [...cmds, planTemplate]), 'prefix-similar non-template still expands');
  } finally { removeDir(dir); }
});

test('expandSkills prepends deduped <skill> blocks in order of first appearance, preserving prose and cites', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-skills-multi-'));
  try {
    const a = skillDir(dir, 'design', 'DESIGN_INSTRUCTIONS');
    const b = skillDir(dir, 'review', 'REVIEW_INSTRUCTIONS');
    const cmds = [a, b];

    const prompt = '<cite zoom="42">old reply</cite>\n\nFirst /skill:review this, then `/skill:design` is just code, actually apply /skill:design and /skill:review again.';
    const expanded = expandSkills(prompt, cmds);
    assert.equal(
      expanded,
      [
        `<skill name="review" location="${b.sourceInfo.path}">\nReferences are relative to ${b.sourceInfo.baseDir}.\n\nREVIEW_INSTRUCTIONS\n</skill>`,
        `<skill name="design" location="${a.sourceInfo.path}">\nReferences are relative to ${a.sourceInfo.baseDir}.\n\nDESIGN_INSTRUCTIONS\n</skill>`,
        prompt,
      ].join('\n\n'),
    );
    assert.deepEqual(parseSkillBlocks(expanded!), { names: ['review', 'design'], body: prompt });
  } finally { removeDir(dir); }
});

test('Inbox.claimSkillBlocks claims both native single-leading and multi/mid-message expanded inputs without colliding with plain messages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-inbox-skills-'));
  try {
    const inbox = new Inbox(dir);
    const single = inbox.record('/skill:alpha  run it ');
    const mid = inbox.record('please /skill:alpha and /skill:beta now');
    const cited = inbox.record('<cite zoom="1">hi</cite>\n\nuse /skill:alpha');

    assert.equal(inbox.claimSkillBlocks(['alpha'], 'run it'), single);
    assert.equal(inbox.claimSkillBlocks(['alpha'], 'run it'), undefined, 'claimed once');
    assert.equal(inbox.claimSkillBlocks(['alpha', 'beta'], 'please /skill:alpha and /skill:beta now'), mid);
    assert.equal(inbox.claimSkillBlocks(['alpha'], '<cite zoom="1">hi</cite>\n\nuse /skill:alpha'), cited);

    // Native expansion `/skill:review check this` must never steal a pending plain `check this` receipt (in either arrival order).
    const plainFirst = inbox.record('check this');
    const nativeSecond = inbox.record('/skill:review check this');
    assert.equal(inbox.claimSkillBlocks(['review'], 'check this'), nativeSecond);
    assert.equal(inbox.claim('check this'), plainFirst);

    const nativeFirst = inbox.record('/skill:review check that');
    const plainSecond = inbox.record('check that');
    assert.equal(inbox.claimSkillBlocks(['review'], 'check that'), nativeFirst);
    assert.equal(inbox.claim('check that'), plainSecond);

    // A plain message alone is never claimed by a native single-leading skill expansion.
    const plainOnly = inbox.record('plain only');
    assert.equal(inbox.claimSkillBlocks(['review'], 'plain only'), undefined);
    assert.equal(inbox.claim('plain only'), plainOnly);
  } finally { removeDir(dir); }
});

test('real Pi session expands mid-message, multiple, and cited skills, keeps single leading unchanged, and claims inbox receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-skills-session-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  const seenPrompts: string[] = [];
  try {
    createProfile('fixture');
    const config = loadConfig(profilePath('fixture'));
    saveConfig(profilePath('fixture'), { ...config, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    const skillsRoot = join(dir, 'skills');
    const alpha = skillDir(skillsRoot, 'alpha', 'ALPHA_BODY');
    const beta = skillDir(skillsRoot, 'beta', 'BETA_BODY');

    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
      streamSimple(model, context) {
        const isCompaction = context.messages.some(m => m.role === 'system' && m.content === COMPACT);
        if (!isCompaction) {
          const last = context.messages.findLast(m => m.role === 'user');
          if (last) seenPrompts.push(textContent(last.content));
        }
        const reply = answer('Done.'); reply.api = model.api; reply.provider = model.provider; reply.model = model.id;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message: reply }); stream.end(); });
        return stream;
      },
    });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true,
      noSkills: true, additionalSkillPaths: [skillsRoot], noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
      resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom', 'date'] })).session;
    await session.bindExtensions({});

    // 1. Single leading skill: unchanged Pi native expansion (leading token stripped).
    await session.prompt('/skill:alpha   Do single. ');
    // 2. Mid-message + multiple skills + code span + unknown + duplicate.
    const multi = 'Check /skill:beta, skip `/skill:alpha` here, then apply /skill:alpha and /skill:nope and /skill:beta.';
    await session.prompt(multi);
    // 3. Citation + skill: quoted /skill:beta inside <cite> and <comment> must NOT load beta; /skill:alpha in prose DOES load.
    const withCite = '<cite zoom="0">prior /skill:beta quote</cite>\n<comment>re /skill:beta</comment>\n\nUse /skill:alpha on this.';
    await session.prompt(withCite);
    // 4. Citation-only quoted skill + backtick-only message: no expansion at all.
    const citeOnly = '<cite zoom="0">quoted /skill:alpha</cite>\n\nJust talking about `/skill:alpha` in backticks.';
    await session.prompt(citeOnly);

    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose(); session = undefined;

    const main = join(dir, 'profiles', 'fixture', 'main');
    const log = readdirSync(main).flatMap(file => readFileSync(join(main, file), 'utf8').trim().split('\n')).map(line => JSON.parse(line));
    const userLogs = log.filter(e => e.kind === 'user').map(e => e.text as string);
    assert.equal(userLogs.length, 4);

    // 1. Native single leading
    assert.equal(
      userLogs[0],
      `<skill name="alpha" location="${alpha.sourceInfo.path}">\nReferences are relative to ${alpha.sourceInfo.baseDir}.\n\nALPHA_BODY\n</skill>\n\nDo single.`,
    );
    // 2. Multi + mid-message: beta first, then alpha, body preserved verbatim.
    assert.equal(
      userLogs[1],
      `<skill name="beta" location="${beta.sourceInfo.path}">\nReferences are relative to ${beta.sourceInfo.baseDir}.\n\nBETA_BODY\n</skill>\n\n<skill name="alpha" location="${alpha.sourceInfo.path}">\nReferences are relative to ${alpha.sourceInfo.baseDir}.\n\nALPHA_BODY\n</skill>\n\n${multi}`,
    );
    // 3. Citation + skill
    assert.equal(
      userLogs[2],
      `<skill name="alpha" location="${alpha.sourceInfo.path}">\nReferences are relative to ${alpha.sourceInfo.baseDir}.\n\nALPHA_BODY\n</skill>\n\n${withCite}`,
    );
    // 4. Quoted citation + backtick-only message is untouched.
    assert.equal(userLogs[3], citeOnly);

    // Every input was claimed from the inbox (nothing left to recover on restart).
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'profiles', 'fixture', 'pending-inputs.json'), 'utf8')), []);
    assert.equal(seenPrompts.length, 4);
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});

test('a leading registered Pi prompt template still expands when its arguments mention /skill:', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-skills-template-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = dir;
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  const seenPrompts: string[] = [];
  try {
    createProfile('fixture');
    const config = loadConfig(profilePath('fixture'));
    saveConfig(profilePath('fixture'), { ...config, compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
    const skillsRoot = join(dir, 'skills');
    skillDir(skillsRoot, 'alpha', 'ALPHA_BODY');
    const templatesRoot = join(dir, 'prompts');
    mkdirSync(templatesRoot, { recursive: true });
    writeFileSync(join(templatesRoot, 'plan.md'), 'TEMPLATE_EXPANDED: $@\n');

    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null,
      modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
      streamSimple(model, context) {
        const isCompaction = context.messages.some(m => m.role === 'system' && m.content === COMPACT);
        if (!isCompaction) {
          const last = context.messages.findLast(m => m.role === 'user');
          if (last) seenPrompts.push(textContent(last.content));
        }
        const reply = answer('Done.'); reply.api = model.api; reply.provider = model.provider; reply.model = model.id;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message: reply }); stream.end(); });
        return stream;
      },
    });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager, noExtensions: true, noContextFiles: true,
      noSkills: true, additionalSkillPaths: [skillsRoot], noPromptTemplates: true, additionalPromptTemplatePaths: [templatesRoot], extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.inMemory(dir);
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
      resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom', 'date'] })).session;
    await session.bindExtensions({});

    await session.prompt('/plan use /skill:alpha');
    assert.equal(seenPrompts.length, 1);
    assert.ok(seenPrompts[0].includes('TEMPLATE_EXPANDED: use /skill:alpha'), 'prompt template expanded');
    assert.ok(!seenPrompts[0].includes('<skill name="alpha"'), 'did not prepend <skill> ahead of /plan');
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});
