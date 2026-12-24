/** Pi's skill name grammar (`validateName` in Pi's `core/skills.ts`): lowercase letters, digits and hyphens. */
const SKILL_TOKEN = /(?<=^|\s)\/skill:([a-z0-9][a-z0-9-]*)(?![\w-])/g;
/** Opening and closing of a CommonMark fenced code block (3+ backticks or tildes, up to 3 leading spaces). */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** A blank line separating Markdown paragraphs (inline code spans cannot cross one). */
const BLANK_LINE = /\r?\n[ \t]*\r?\n/;
/** Leading `<cite>` / `<comment>` head produced by `optchat-app`: quoted `/skill:` tokens inside citations must not load skills. */
const CITE_HEAD = /^(?:<cite(?: zoom="[\d+]+")?(?:\/>|>[\s\S]*?<\/cite>)(?:\r?\n<comment>[\s\S]*?<\/comment>)?(?:\r?\n)?)+/;
/** One expanded `<skill>` block, matching Pi's `_expandSkillCommand` / `parseSkillBlock`. */
const SKILL_BLOCK = /<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n|$)/y;

export interface ParsedSkillBlocks {
  names: string[];
  body: string;
}

/** Ranges of fenced code blocks (CommonMark ``` / ~~~) and inline backtick spans (within a paragraph) in `text`. */
function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  const scanInline = (from: number, to: number) => {
    if (from >= to) return;
    const runs = [...text.slice(from, to).matchAll(/`+/g)];
    for (let k = 0; k < runs.length; k++) {
      const open = runs[k];
      const close = runs.findIndex((run, m) => m > k && run[0].length === open[0].length);
      if (close < 0) continue;
      const openEnd = from + open.index + open[0].length;
      const closeStart = from + runs[close].index;
      if (BLANK_LINE.test(text.slice(openEnd, closeStart))) continue;
      ranges.push([from + open.index, closeStart + runs[close][0].length]);
      k = close;
    }
  };
  let fence: { char: string; len: number; start: number } | undefined;
  let prose = 0, at = 0;
  for (const line of text.split('\n')) {
    const end = at + line.length, bare = line.replace(/\r$/, '');
    if (fence) {
      const close = FENCE_CLOSE.exec(bare)?.[1];
      if (close && close[0] === fence.char && close.length >= fence.len) {
        ranges.push([fence.start, end]);
        fence = undefined;
        prose = end + 1;
      }
    } else {
      const open = FENCE_OPEN.exec(bare);
      if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
        scanInline(prose, at);
        fence = { char: open[1][0], len: open[1].length, start: at };
      }
    }
    at = end + 1;
  }
  if (fence) ranges.push([fence.start, text.length]);
  else scanInline(prose, text.length);
  return ranges;
}

/** All `/skill:<name>` occurrences in `text` after any leading `<cite>`/`<comment>` head and outside code spans, in order. */
export function findSkillTokens(text: string): string[] {
  const head = CITE_HEAD.exec(text)?.[0];
  const prose = head ? text.slice(head.length) : text;
  const afterSpace = !head || /\s$/.test(head);
  const skipped = codeRanges(prose);
  const names: string[] = [];
  for (const match of prose.matchAll(SKILL_TOKEN)) {
    const start = match.index;
    if (start === 0 && !afterSpace) continue;
    if (skipped.some(([from, to]) => start >= from && start < to)) continue;
    names.push(match[1]);
  }
  return names;
}

/** Unique `/skill:<name>` names referenced in `text` outside leading citations and code spans, in order of first appearance. */
export function scanSkillTokens(text: string): string[] {
  return [...new Set(findSkillTokens(text))];
}

/** Leading `<skill name="..." location="...">...</skill>` blocks emitted by Pi or `expandSkills`, plus the remaining body. */
export function parseSkillBlocks(text: string): ParsedSkillBlocks | null {
  const names: string[] = [];
  let at = 0;
  for (let match: RegExpExecArray | null; SKILL_BLOCK.lastIndex = at, (match = SKILL_BLOCK.exec(text)); at = SKILL_BLOCK.lastIndex) {
    names.push(match[1]);
  }
  if (!names.length) return null;
  return { names, body: text.slice(at) };
}
