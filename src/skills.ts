import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stripFrontmatter, type SlashCommandInfo } from '@earendil-works/pi-coding-agent';
import { findSkillTokens, parseSkillBlocks, scanSkillTokens, type ParsedSkillBlocks } from './skill-tokens.ts';

export { parseSkillBlocks, scanSkillTokens, type ParsedSkillBlocks };

const SKILL_PREFIX = 'skill:';

/** True when `text` is a single leading `/skill:<name>` whose token appears only once (so Pi's native expansion matches verbatim). */
function isNativeSingleLeading(text: string, name: string, count: number): boolean {
  if (count !== 1 || !text.startsWith(`/skill:${name}`)) return false;
  const after = text.slice(`/skill:${name}`.length);
  return after === '' || after.startsWith(' ');
}

/**
 * Expands mid-message and multi-skill `/skill:<name>` invocations into leading `<skill>` blocks matching Pi's own format.
 * Returns `undefined` when nothing needs rewriting (no known skills, already expanded, a leading registered prompt template,
 * or a single leading `/skill:<name>` left to Pi).
 */
export function expandSkills(text: string, commands: readonly SlashCommandInfo[], options?: { onError?: (path: string, error: unknown) => void; expandLeading?: boolean }): string | undefined {
  if (!text.includes('/skill:')) return undefined;
  if (parseSkillBlocks(text)) return undefined;
  // Don't prepend `<skill>` in front of a leading registered prompt template (`/plan ...`), which Pi expands right after input hooks.
  if (text.startsWith('/')) {
    const first = /^\/([^\s]+)/.exec(text)?.[1];
    if (first && commands.some(cmd => cmd.source === 'prompt' && cmd.name === first)) return undefined;
  }

  const byName = new Map<string, SlashCommandInfo>();
  for (const cmd of commands) {
    if (cmd.source === 'skill' && cmd.name.startsWith(SKILL_PREFIX)) {
      const name = cmd.name.slice(SKILL_PREFIX.length);
      if (!byName.has(name)) byName.set(name, cmd);
    }
  }
  if (!byName.size) return undefined;

  const counts = new Map<string, number>();
  const known: string[] = [];
  for (const name of findSkillTokens(text)) {
    if (!byName.has(name)) continue;
    if (!counts.has(name)) known.push(name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (!known.length) return undefined;
  const singleLeading = known.length === 1 && isNativeSingleLeading(text, known[0], counts.get(known[0])!);
  if (singleLeading && !options?.expandLeading) return undefined;

  const blocks: string[] = [];
  for (const name of known) {
    const cmd = byName.get(name)!;
    const filePath = cmd.sourceInfo.path;
    const baseDir = cmd.sourceInfo.baseDir ?? dirname(filePath);
    try {
      const body = stripFrontmatter(readFileSync(filePath, 'utf-8')).trim();
      blocks.push(`<skill name="${name}" location="${filePath}">\nReferences are relative to ${baseDir}.\n\n${body}\n</skill>`);
    } catch (error) {
      options?.onError?.(filePath, error);
    }
  }
  if (!blocks.length) return undefined;
  if (singleLeading) {
    const args = text.slice(`/skill:${known[0]}`.length).trim();
    return args ? `${blocks[0]}\n\n${args}` : blocks[0];
  }
  return `${blocks.join('\n\n')}\n\n${text}`;
}
