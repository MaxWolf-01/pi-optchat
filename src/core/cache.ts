import { isView } from './memory.ts';
import { viewEnd } from './messages.ts';
import { AT_WORK } from './prompts.ts';

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The view in blocks of 4 lines counted from its start (recipe §3.3), byte for byte. While the view only grows at its end,
 * every block but the last is the same in the next call. */
export function splitView(text: string) {
  const pieces: string[] = [];
  let offset = 0;
  for (let count = 0, at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1))
    if (++count % 4 === 0) { pieces.push(text.slice(offset, at + 1)); offset = at + 1; }
  pieces.push(text.slice(offset));
  return pieces;
}

/** How many blocks before the view's last whole one each mark sits. Anthropic looks back only 20 blocks from a mark for an
 * earlier entry, so the marks 20 and 40 blocks back still find the last call's entry after a turn of tool calls adds up to
 * 60 blocks (240 lines). With the end of the request, that is Anthropic's limit of 4 marks (LIMIT). When the end and the system
 * prompt both take a mark, the view gives up the one 40 blocks back, which leaves 40 blocks (160 lines). */
const MARKS = [0, 20, 40], LIMIT = 4;

export interface CacheOptions {
  /** `false` leaves the end of the request unmarked: a compaction's task is never sent again, so marking it would only write
   * it at 1.25× (#197). */
  end?: boolean;
  /** Also marks the system prompt, so the tools and the prompt get a cache entry that does not depend on the view. A request
   * reads it when the view's entry is out of reach: the conversation is new, a merge rewrote the view, or the provider answers
   * from more than one cache (a multi-region endpoint). `true` marks the end of the prompt, which is the end of its last block. A string
   * marks the end of that text where the prompt's last block starts with it, for an app whose conversations start with the same
   * text and go on with their own (a user's name, a tenant's data): they then read one another's entry for the tools and that
   * text. A last block that does not start with the string is marked at its end. Off by default, because with the end's mark it
   * takes one of the view's (see MARKS). */
  system?: boolean | string;
  /** The mark every marked block gets; by default the one Pi put on the request (see markOf). */
  mark?: Record<string, unknown>;
}

/** The cache mark a request already carries, which holds Pi's cache retention (`PI_CACHE_RETENTION=long` gives it a 1-hour ttl),
 * or a 5-minute mark when it carries none. */
export function markOf(payload: Record<string, unknown>): Record<string, unknown> {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const blocks = [payload.system, payload.tools, ...messages.map(m => record(m) ? m.content : undefined)].flatMap(b => Array.isArray(b) ? b : []);
  const found = blocks.find(b => record(b) && record(b.cache_control));
  return record(found) && record(found.cache_control) ? { ...found.cache_control } : { type: 'ephemeral' };
}

/** The status line's own message, in Pi's context and in Anthropic's payload alike. */
export const isAtWork = (message: unknown) => record(message) && message.role === 'user' && Array.isArray(message.content) && message.content.length === 1
  && record(message.content[0]) && typeof message.content[0].text === 'string' && message.content[0].text.startsWith(AT_WORK);
function lastBlock(message: Record<string, unknown>) {
  if (typeof message.content === 'string') message.content = [{ type: 'text', text: message.content }];
  const block: unknown = Array.isArray(message.content) ? message.content.at(-1) : undefined;
  return record(block) ? block : undefined;
}

/** Anthropic: marks on the view (see MARKS) plus a mark at the end of the request, so the next call finds the last one's entry
 * and pays only for the lines after it. The end mark sits on the last block itself rather than as top-level automatic caching:
 * a proxy or setting that gives block marks a 1h TTL makes Anthropic refuse a top-level mark, whose TTL defaults to 5m, on the
 * same block ("Top-level cache_control has ttl='5m' but the target block already has cache_control with ttl='1h'"). */
export function cachePayload(payload: unknown, { end: markEnd = true, system = false, mark }: CacheOptions = {}): unknown {
  if (!record(payload) || !Array.isArray(payload.messages)) return payload;
  const cache = mark ?? markOf(payload);
  const messages = payload.messages;
  let prompt: Record<string, unknown> | undefined;
  const view = new Set<unknown>();
  for (const message of messages) {
    if (!record(message) || message.role !== 'user' || !Array.isArray(message.content)) continue;
    const at = message.content.findIndex((block: unknown) => record(block) && block.type === 'text' && typeof block.text === 'string' && isView(block.text));
    if (at < 0) continue;
    if (system) prompt = systemBlock(payload, system);
    // Text after the view (a subagent's task, an app's afterView) goes in its own block, so siblings share the view's marks.
    const text: string = message.content[at].text, end = viewEnd(text) ?? text.length;
    const pieces = splitView(text.slice(0, end)), marked = new Set(MARKS.slice(0, LIMIT - Number(markEnd) - (prompt ? 1 : 0)).map(back => pieces.length - 2 - back));
    const blocks = pieces.map((text, j) => ({ type: 'text', text, ...(marked.has(j) ? { cache_control: { ...cache } } : {}) }));
    message.content.splice(at, 1, ...blocks, ...(end < text.length ? [{ type: 'text', text: text.slice(end) }] : []));
    for (const block of blocks) view.add(block);
    break;
  }
  if (!view.size) return payload;
  // These marks only: Pi's own system, tool and recent-message marks are dropped, their lifetime kept.
  for (const section of [payload.system, payload.tools]) {
    if (Array.isArray(section)) for (const item of section) if (record(item)) delete item.cache_control;
  }
  if (prompt) prompt.cache_control = { ...cache };
  for (const message of messages) {
    if (!record(message)) continue;
    delete message.cache_control;
    if (Array.isArray(message.content)) for (const item of message.content) if (record(item) && !view.has(item)) delete item.cache_control;
  }
  // The status line changes between calls, so the turn's mark goes on the block before it rather than at the end of the request.
  // Pi may end the request with an empty system message carrying settings (effort); it holds nothing to cache.
  const [before, last] = messages.filter(message => !record(message) || message.role !== 'system').slice(-2);
  const turn = isAtWork(last) && record(before) && before.role === 'user' ? lastBlock(before) : undefined;
  const end = markEnd ? turn ?? endBlock(messages) : undefined;
  if (end) end.cache_control = { ...cache };
  return payload;
}

/** The system block that takes the mark: the prompt's last block, or the `shared` text it starts with, which then becomes a
 * block of its own. The split leaves the prompt's text as it was, and the cache reads a prefix block by block, so requests
 * whose prompts start with the same text share the entry that ends there. */
function systemBlock(payload: Record<string, unknown>, shared: true | string) {
  if (typeof payload.system === 'string') {
    if (!payload.system) return undefined;
    payload.system = [{ type: 'text', text: payload.system }];
  }
  if (!Array.isArray(payload.system)) return undefined;
  const blocks: unknown[] = payload.system, last = blocks.at(-1);
  if (!record(last) || (typeof last.text === 'string' && !last.text)) return undefined;
  if (shared === true || typeof last.text !== 'string' || last.text === shared || !last.text.startsWith(shared)) return last;
  const head = { ...last, text: shared };
  blocks.splice(-1, 1, head, { ...last, text: last.text.slice(shared.length) });
  return head;
}

/** The last block of the last non-system message that can carry a mark (thinking blocks can't). */
function endBlock(messages: unknown[]) {
  const message = messages.filter(m => !record(m) || m.role !== 'system').at(-1);
  if (!record(message)) return undefined;
  if (typeof message.content === 'string') return lastBlock(message);
  if (!Array.isArray(message.content)) return undefined;
  const block: unknown = message.content.findLast((b: unknown) => record(b) && b.type !== 'thinking' && b.type !== 'redacted_thinking');
  return record(block) ? block : undefined;
}
