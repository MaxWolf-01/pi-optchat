import { record } from '../core/cache.ts';

// T3 projects its composer into ordinary Claude and Codex messages. The projection is shared,
// even when the session's entrypoint doesn't identify T3 (e.g. a custom launcher).
export interface Prompt { kind: 'user' | 'work'; text: string }

function quote(text: string, comment?: string | null) {
  return comment ? `On “${text}”: ${comment}` : `“${text}”`;
}

/** T3's assistantCitations.ts: each marker refers to one object in an appended JSON array.
 * A context envelope or attachments may follow. Leave malformed citations intact. */
function citations(text: string) {
  const start = text.indexOf('<assistant_citations>'), close = '</assistant_citations>';
  if (start < 0) return text;
  const end = text.indexOf(close, start), array = text.indexOf('[', start);
  if (end < 0 || array < 0) return text;
  let data: unknown;
  try { data = JSON.parse(text.slice(array, end)); } catch { return text; }
  if (!Array.isArray(data) || !data.length) return text;
  const quotes = new Map<string, string>();
  for (const item of data) {
    if (!record(item) || typeof item.id !== 'string' || !record(item.citation)) return text;
    const { text: excerpt, comment } = item.citation;
    if (typeof excerpt !== 'string' || comment != null && typeof comment !== 'string') return text;
    quotes.set(item.id, quote(excerpt, comment));
  }
  const unused = new Set(quotes.keys());
  const body = text.slice(0, start).trimEnd().replace(/\[(assistant-quote-\d+)\]/g, (marker, id: string) => {
    unused.delete(id);
    return quotes.get(id) ?? marker;
  });
  return unused.size ? text : body + text.slice(end + close.length);
}

/** Review and preview annotations can contain the whole request. Keep those words, not
 * a terminal dump, diff, DOM snapshot, or the instructions for retrieving a thread. */
function annotation(body: string) {
  // Review comments are indented; preview comments run up to the next field.
  const review = /^comment:((?:\n  .*)+)/m.exec(body)?.[1];
  const preview = /^comment: (.*)/ims.exec(body)?.[1]?.split(/^(?:targets:|requested visual changes:|screenshot:|element \d+:|<element_context>|The attached screenshot is)/im, 1)[0];
  const changes = /^requested visual changes:(?:\n- .*)+/im.exec(body)?.[0];
  return [review?.replace(/^  /gm, '').trim() ?? preview?.trim(), changes].filter(Boolean).join('\n');
}

function context(text: string) {
  if (!text.includes('<') && !text.includes('Untrusted captured-window')) return text;
  const stripped = text.replace(/<t3_context version="1">([\s\S]*?)<\/t3_context>/g, (_, envelope: string) => {
    const notes: string[] = [];
    for (const [, body] of envelope.matchAll(/<context kind="(?:review-comment|preview-annotation)" id="[^"]*">([\s\S]*?)<\/context>/g)) {
      const note = annotation(body);
      if (note) notes.push(note);
    }
    return notes.join('\n');
  });
  return (stripped === text ? text : stripped.replace(/\[([^\[\]\n]+); ref=[^\]\s]+\]/g, '[$1]'))
    .replace(/^<(terminal_context|element_context|preview_annotation)>([\s\S]*?)<\/\1>/gm,
      (_, tag: string, body: string) => tag === 'preview_annotation' ? annotation(body) : '')
    .replace(/<review_comment\b[^>]*>([\s\S]*?)<\/review_comment>/g, (_, body: string) => body.split('\n```')[0].trim())
    .replace(/^Untrusted captured-window data follows as JSON\.[\s\S]*?^End untrusted captured-window data\./gm, '');
}

const preambles = [
  'You are in a side chat beside the main thread.', 'Context handoff (',
  'Note: the T3 server restarted,', 'Note: the agent runtime process exited,',
  'Note: Stop on this thread also stopped these delegated tasks', 'Note: T3 Code stopped your previous turn',
  'The preceding assistant response in this thread came from a separate scheduled run.',
];
const tools = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
const ultrathink = /^Ultrathink:\n/;
const userBoundary = '\n\nUser message:\n';
export const historical = (text: string) => /^\[Historical (?:user|assistant); [^\n]+\]\n/.test(text);

/** withMessageSenderNote and restartSteerPrompt. A tools note also wraps prompts typed
 * at the CLI. A carried agent steer can precede an explicit user message in the same turn. */
function sender(text: string): Prompt {
  const first = text.split('\n', 1)[0];
  const agent = first.startsWith('[T3 Code: the agent in T3 thread "') && first.endsWith(' sent this message, not the user.]');
  const scheduled = first.startsWith('[T3 Code: scheduled task "') && first.endsWith(' sent this prompt, not the user typing in this chat.]');
  if (agent || scheduled) {
    const boundary = text.indexOf(userBoundary);
    if (boundary < 0) return { kind: 'work', text: text.slice(first.length).trimStart() };
    text = text.slice(boundary + userBoundary.length).replace(ultrathink, '');
  }
  return { kind: 'user', text: text.split('\n', 1)[0] === tools ? text.slice(tools.length).trimStart() : text };
}

const continuations = new Set(['Continue from where you left off.', 'Continue where you left off.', 'Background task completed.', '/compact']);
export function t3Prompt(raw: string): Prompt | undefined {
  // Codex can prepend MCP state in the same input_text as the sender or handoff.
  let text = raw.replace(/^<(external_mcp_app_[^\s>]+)(?: updated_at="[^"]*")?>[\s\S]*?<\/\1>\s*/gm, '')
    .replace(ultrathink, '');
  if (preambles.some(prefix => text.startsWith(prefix))) {
    // Handed-off history can itself contain earlier prompts.
    const boundary = text.lastIndexOf(userBoundary);
    if (boundary < 0) return;
    text = text.slice(boundary + userBoundary.length).replace(ultrathink, '');
  }
  const prompt = sender(text);
  text = context(prompt.text).replace(ultrathink, '');
  if (text !== prompt.text) text = text.trim();
  if (!text.trim() || historical(text) || continuations.has(text.trim())
    || text.startsWith('Continue where you left off. Your last turn was cut short,')) return;
  const delegated = /^Delegated tasks? (?:node:|\S+ (?:reached (?:a )?terminal state|asked a question|is blocked on a question))/.test(text);
  const linked = text.replace(/\[Assistant quote\]\(t3-citation:\/\/v1\/[^\s)?]+\?([^\s)]*)\)/g, (source, query: string) => {
    const params = new URLSearchParams(query), excerpt = params.get('text');
    return excerpt ? quote(excerpt, params.get('comment')) : source;
  });
  return { kind: delegated ? 'work' : prompt.kind, text: citations(linked) };
}
