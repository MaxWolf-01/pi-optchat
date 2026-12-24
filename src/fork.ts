import { isRetryableAssistantError, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { bytes, cut, Refused, withoutImportHeads, type Compressor } from './core/memory.ts';
import { compaction, IMPORT_GUIDANCE, pointedCompaction, summaryLimit, tooLong } from './core/prompts.ts';
import { cachePayload, record, splitView } from './core/cache.ts';
import { ACCEPTED_BYTES, primeFirst, retryTransient } from './core/compactor.ts';

/** A finished turn, or a running one up to its refresh, as a fork continues it: the last request it sent, byte for byte, its
 * reply's text, and its model. */
export interface Turn { payload: Record<string, unknown>; answer: string; model: Model<Api> }

/** The last finished turn. While a turn runs, a fork waits for it to end, so a summary starts from the turn its message was in.
 * A turn that moves into memory midway (#146) waits for its own summaries, so there it counts as finished, then starts again. */
export class Turns {
  /** Undefined before the first turn; null after a turn on a model no fork can continue. */
  private last?: Turn | null;
  private running?: { ended: Promise<void>; end: () => void };
  private readonly first = Promise.withResolvers<void>();
  /** Resolves once a turn has finished: a merge waits for it (see Memory's `mergesAfter`). */
  readonly begun = this.first.promise;
  /** A turn started. */
  start() {
    if (this.running) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.running = { ended: promise, end: resolve };
  }
  /** A turn ended; without `turn` it sent no request, and the one before stays the last. */
  finish(turn?: Turn | null) {
    if (turn !== undefined) { this.last = turn; this.first.resolve(); }
    this.running?.end(); this.running = undefined;
  }
  /** The last finished turn, even while another runs. */
  get finished() { return this.last ?? undefined; }
  /** The last finished turn once none runs. */
  async latest(signal: AbortSignal) {
    while (this.running) {
      signal.throwIfAborted();
      const { promise: aborted, resolve } = Promise.withResolvers<void>(), abort = () => resolve();
      signal.addEventListener('abort', abort, { once: true });
      await Promise.race([this.running.ended, aborted]);
      signal.removeEventListener('abort', abort);
    }
    signal.throwIfAborted();
    return this.finished;
  }
}

/** Effort as Anthropic takes it per message; a level below low runs at low. */
const effortOf = (level: ThinkingLevel) => level === 'off' || level === 'minimal' ? 'low' : level;
const text = (role: 'user' | 'assistant', value: string) => ({ role, content: [{ type: 'text', text: value }] });

export interface ForkOptions {
  onUsage?: (reply: AssistantMessage) => void;
  /** The longest line kept without a retry. */
  accepted?: () => number;
  onHeaders?: (headers: Record<string, string>) => void;
  /** Whether a merge of 8 messages or more opens with their gist. */
  gist?: () => boolean;
}

/**
 * A compressor that writes a line with the main agent's model, from the cache its turns wrote.
 *
 * A message's line forks the last finished turn: the turn's last request unchanged, then its reply and the task, so all of
 * it is read from the cache. It waits while a turn runs, since the message may be in it. The message is almost always in
 * the forked request already, so the task names it by its start and end instead of repeating it, which would be paid again
 * as a cache write; a message the request does not hold is quoted whole.
 *
 * A merge needs nearby context, not the whole chat at full detail, so it is sent the compactions' own view (`input.context`,
 * the chat merged further, 16-32 KB) after the turns' tools and system prompt, as the recipe's compactions are. Parallel
 * merges share that view, so the first primes the cache and the rest read it.
 *
 * With no turn to fork, `fallback` writes the line: a message's before the first turn, which waits on it, and every one after a
 * turn on a model no fork can continue. Memory starts no merge before the first turn has ended (`Turns.begun`).
 *
 * The task runs at `effort`, set by a system message after it: Anthropic keeps the cached prefix through a per-message
 * effort change, where a changed top-level effort would start the cache over. With `gist`, a merge of 8 messages or more
 * opens with their gist. A line over `accepted` bytes is asked for again in the same conversation, as the compactor does.
 * A message with images goes to `fallback`, which sends them beside their names and copes with a model that refuses one.
 */
export function createForkCompressor(registry: ModelRegistry, turns: Turns, effort: () => ThinkingLevel, fallback: Compressor,
  { onUsage = () => {}, onHeaders, accepted = () => ACCEPTED_BYTES, gist = () => false }: ForkOptions = {}): Compressor {
  const gate = primeFirst();
  return async (input, signal) => {
    if (input.images.length) return fallback(input, signal);
    const merge = input.part.l > 0, turn = merge ? turns.finished : await turns.latest(signal);
    if (!turn || !Array.isArray(turn.payload.messages)) return fallback(input, signal);
    const guidance = input.historical ? IMPORT_GUIDANCE + '\n\n' : '';
    let messages: unknown[], prefix: string | undefined;
    if (merge) {
      messages = [{ role: 'user', content: [{ type: 'text', text: input.context }, { type: 'text', text: `\n\n${guidance}${compaction({ ...input, gist: gist() })}` }] }];
      const view = splitView(input.context);
      prefix = view.length > 1 ? `${turn.model.id}\n${view.slice(0, -1).join('')}` : undefined;
    } else {
      const answer = text('assistant', turn.answer || '(no reply)');
      const held = holds([...turn.payload.messages, answer], input.source);
      messages = [...turn.payload.messages, answer, text('user', `${guidance}${held ? pointedCompaction(input) : compaction(input)}`)];
    }
    messages.push({ role: 'system', content: [], output_config: { effort: effortOf(effort()) } });
    const reserved = Math.max(0, input.reservedBytes ?? 0), limit = summaryLimit(reserved);
    const ask = async () => {
      const warmed = prefix ? await gate(prefix, signal) : () => {};
      try {
        const payload = request(turn.payload, messages, merge);
        const reply = await registry.streamSimple(turn.model, { messages: [] }, { signal, onPayload: () => payload, onResponse: response => onHeaders?.(response.headers) }).result();
        warmed(reply.stopReason !== 'error' && reply.stopReason !== 'aborted');
        return reply;
      } finally { warmed(false); }
    };
    // What a reply is worth follows the compactor (core/compactor.ts): a refusal keeps the source's start, a cut-off or empty one is asked again.
    const tries: string[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      const reply = await retryTransient(ask, onUsage, isRetryableAssistantError, undefined, signal);
      if (reply.stopReason === 'error' && reply.rawStopReason !== undefined && reply.rawStopReason !== 'error' && !isRetryableAssistantError(reply))
        throw new Refused(reply.errorMessage ?? `Fork stopped: ${reply.rawStopReason}`);
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage ?? `Fork ${reply.stopReason}`);
      if (reply.stopReason === 'length' || reply.content.some(c => c.type === 'toolCall')) continue;
      // The view shows each line under its id+n| head, which a line can copy.
      const said = reply.content.filter(c => c.type === 'text').map(c => c.text).join('').trim().replace(/^\d+\+\d+\|\s*/, '');
      const line = reserved ? withoutImportHeads(said) : said;
      if (!line) continue;
      tries.push(line);
      const size = bytes(line) + reserved;
      if (size <= accepted() && size < bytes(input.source)) break;
      messages.push(text('assistant', line), text('user', tooLong(bytes(line), cut(line, limit), limit)));
    }
    if (!tries.length) throw new Refused('Fork returned no whole line in 5 tries.');
    const shortest = tries.reduce((a, b) => bytes(a) <= bytes(b) ? a : b), room = Math.max(limit, accepted() - reserved);
    return reserved && bytes(shortest) > room ? cut(shortest, room) : shortest;
  };
}

/**
 * The request a fork sends, with its cache marks where they read what is cached and write nothing new: the task is asked
 * once, so caching it would only pay the write. A merge's marks sit on the compactions' view, with the 5-minute lifetime:
 * the merges of one batch read it within seconds. A message's line keeps the turn's marks, which already sit where the turn
 * was cached.
 */
function request(base: Record<string, unknown>, messages: unknown[], merge: boolean) {
  // cachePayload splits the view into marked blocks in place, so each attempt marks a copy.
  const payload = structuredClone({ ...base, messages });
  if (merge) cachePayload(payload, { end: false, mark: { type: 'ephemeral' } });
  return payload;
}

/** Whether one of `messages` is the message `source`, found by its first and last characters, its `kind: ` and a tool result's
 * `name: ` aside. */
function holds(messages: unknown[], source: string) {
  const said = source.replace(/^echo: [^:]*: |^[^:]*: /, ''), escaped = (part: string) => JSON.stringify(part).slice(1, -1);
  const head = escaped(said.slice(0, 120)), tail = escaped(said.slice(-120));
  return tail.length > 20 && messages.some(message => { const json = JSON.stringify(message); return json.includes(head) && json.includes(tail); });
}

/** The request as a fork resends it, copied when the turn sends it: Pi may change the object after. */
export const snapshot = (payload: unknown) => record(payload) ? structuredClone(payload) : undefined;
