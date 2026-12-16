import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { isRetryableAssistantError, type AssistantMessage, type ImageContent } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { Children } from './agents.ts';
import { reasoningFor } from './compactor.ts';
import { record } from './core/cache.ts';
import { isImage } from './core/images.ts';
import { isView } from './core/memory.ts';
import { splitChildTask, textContent, viewEnd } from './core/messages.ts';
import { noteLimits, noteRefusal } from './limits.ts';
import type { ModelChoice } from './profiles.ts';
import { HANDOFF_REQUEST, windowTitlePrompt } from './prompts.ts';
import { requireLocal, runMessages } from './runs.ts';
import { parseSkillBlocks } from './skill-tokens.ts';
import { MAIN_GUIDANCE, typedText } from './transcript.ts';
import type { WindowTitleOptions } from './window-client.ts';

const CONTEXT = 8000, PER_TURN = 2000, OMITTED = '[Earlier content truncated]\n\n';
type Turn = { role: 'user' | 'assistant'; text: string; images: ImageContent[] };

// A large paste often has a question at one end and the relevant error at the other.
function shorten(text: string, limit: number) {
  if (text.length <= limit) return text;
  const half = Math.floor((limit - 3) / 2);
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}`.toWellFormed();
}

/** Adapted from T3 Code's threadTitleContext: a long stretch of assistant updates must not crowd out user decisions. */
function conversation(turns: Turn[]) {
  const first = turns.find(turn => turn.role === 'user');
  const latest = turns.toReversed(), selected = new Map<Turn, string>();
  let remaining = CONTEXT - OMITTED.length;
  const add = (turn: Turn, budget: number) => {
    if (selected.has(turn) || budget < 32) return;
    const part = shorten(turn.text, budget - 2);
    selected.set(turn, part);
    remaining -= part.length + 2;
  };
  if (first) add(first, PER_TURN);
  for (const turn of latest) if (turn.role === 'user') add(turn, Math.min(PER_TURN, remaining - PER_TURN));
  for (const turn of latest) if (turn.role === 'assistant') add(turn, Math.min(PER_TURN, remaining));
  // Spend any unused space on the retained messages, newest requests first.
  for (const role of ['user', 'assistant']) for (const turn of latest) {
    const part = selected.get(turn);
    if (turn.role !== role || part === undefined || part === turn.text) continue;
    const expanded = shorten(turn.text, part.length + remaining);
    selected.set(turn, expanded);
    remaining -= expanded.length - part.length;
  }
  const kept = turns.filter(turn => selected.has(turn));
  const truncated = turns.some(turn => selected.get(turn) !== turn.text);
  const text = kept.map(turn => selected.get(turn)).filter(Boolean).join('\n\n');
  const images = kept.flatMap(turn => turn.images);
  const opener = first?.images[0];
  return { text: text && truncated ? OMITTED + text : text, images: opener ? [opener, ...images.slice(1).slice(-3)] : images.slice(-4) };
}

/** Only what was said here. Terminal windows have the shared memory view in their first saved prompt. */
export function titleEvidence(messages: AgentMessage[], mode: WindowTitleOptions['mode'], vision: boolean) {
  const turns: Turn[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      let text = typedText(message.content).bare.trim();
      if (isView(text)) text = splitChildTask(text)?.task ?? text.slice(viewEnd(text) ?? text.length).trim();
      if (text.startsWith(HANDOFF_REQUEST)) break;
      if (text.startsWith(MAIN_GUIDANCE)) continue;
      const skills = parseSkillBlocks(text);
      if (skills) {
        // Pi removes a single leading invocation but keeps inline and multiple invocations in the body.
        const token = `/skill:${skills.names[0]}`;
        text = skills.names.length === 1 && !skills.body.includes(token) ? `${token} ${skills.body}`.trimEnd() : skills.body.trim();
      }
      const images = vision && Array.isArray(message.content) ? message.content.filter(isImage) : [];
      if (text) text = `USER:\n${text}`;
      if (mode === 'initial') {
        if (!text && !images.length) return;
        return { text: shorten(text, CONTEXT), images: images.slice(0, 4) };
      }
      if (text || images.length) turns.push({ role: 'user', text, images });
    } else if (message.role === 'assistant' && mode === 'regenerate') {
      const text = textContent(message.content).trim();
      if (text) turns.push({ role: 'assistant', text: `ASSISTANT:\n${text}`, images: [] });
    }
  }
  if (turns.length) return conversation(turns);
}

/** No brackets: a title is also part of the [id · title] prefix on reports. */
export function cleanTitle(raw: string) {
  let title = raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
  if (title.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(title);
      if (!record(value) || typeof value.title !== 'string') return '';
      title = value.title;
    } catch { return ''; }
  }
  return title.trim().split(/[\r\n]/, 1)[0].replace(/[[\]]|\*\*/g, '').replace(/\s+/g, ' ').replace(/ +#+$/, '')
    .replace(/^\s*(?:#+\s+)?(?:title:\s*)?/i, '').replace(/^[\s'"`“”‘’]+|[\s'"`“”‘’.,:;!?…]+$/g, '')
    .slice(0, 128).trimEnd().toWellFormed();
}

/** One in-flight title per conversation, independent of the socket carrying the conversation itself. */
export function createWindowTitler(children: Children, registry: ModelRegistry, choice: () => ModelChoice,
  usage: (message: AssistantMessage) => void, directory: string) {
  const pending = new Set<string>();
  return async (id: string, { mode, previousTitle }: WindowTitleOptions, disconnected: AbortSignal) => {
    const run = children.history.records.get(id);
    if (!run?.connected) throw new Error('Expected a connected conversation in this profile');
    requireLocal(run);
    if (mode === 'initial' && run.title) return run.title;
    if (pending.has(id)) throw new Error('Already generating a title for this conversation');
    const selected = choice(), model = registry.find(selected.provider, selected.model);
    if (!model || !registry.hasConfiguredAuth(model)) throw new Error('Profile compactor model unavailable or not signed in');
    const evidence = titleEvidence(runMessages(run), mode, model.input.includes('image'));
    if (!evidence) return;
    const { text, images } = evidence;
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(30_000)]);
    const systemPrompt = windowTitlePrompt(mode, previousTitle ?? run.title);
    const ask = async (attachments: ImageContent[]) => {
      const reply = await registry.streamSimple(model, {
        systemPrompt, messages: [{ role: 'user', content: text ? [{ type: 'text', text }, ...attachments] : attachments, timestamp: Date.now() }],
      }, { signal, reasoning: reasoningFor(model, 'off'), ...(!model.reasoning && { maxTokens: Math.min(512, model.maxTokens) }),
        onResponse: response => noteLimits(directory, response.headers) }).result();
      usage(reply); noteRefusal(directory, reply.errorMessage);
      signal.throwIfAborted();
      return reply;
    };
    pending.add(id);
    try {
      let reply = await ask(images);
      if (text && images.length && reply.stopReason === 'error' && !isRetryableAssistantError(reply)) reply = await ask([]);
      if (reply.stopReason !== 'stop') throw new Error(reply.errorMessage ?? `Title generation ended: ${reply.stopReason}`);
      const title = cleanTitle(textContent(reply.content));
      if (title) return children.saveWindowTitle(run, title, mode);
    } finally { pending.delete(id); }
  };
}
