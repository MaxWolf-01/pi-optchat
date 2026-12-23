import { createReadStream } from 'node:fs';
import { bytes, cap, flat, head, isEntry, NODE, SOURCE, type Part } from '../core/memory.ts';
import { planImport } from '../core/import.ts';
import { readMemory, type Memory } from '../memory.ts';
import { isModelChoice, memoryDirectory, type ModelChoice } from '../profiles.ts';
import { record } from '../core/cache.ts';
import { copyKeys, readConversation, scanChatGPT, SOURCES, withNotes, type Conversation, type ImportedEntry } from './sources.ts';
import { deduplicate, type ImportMode } from './job.ts';

// What choosing an import computes, for Pi's terminal picker and for another app through pi-optchat/files. Pi-free.

/** The combined output of `readConversation` for picks parsed elsewhere, including how many conversations were read. */
export interface ParsedImport { entries: readonly ImportedEntry[]; warnings: readonly string[]; conversations: number }

function isImportedEntry(value: unknown): value is ImportedEntry {
  if (!record(value) || !isEntry({ ...value, i: 0 }) || typeof value.receipt !== 'string' || !/^import:.+/.test(value.receipt)) return false;
  const { origin } = value;
  return origin === undefined || record(origin) && ['source', 'conversation', 'message', 'title'].every(key => typeof origin[key] === 'string')
    && (origin.project === undefined || typeof origin.project === 'string')
    && (origin.forkedFrom === undefined || typeof origin.forkedFrom === 'string');
}

/** Check a parsed message received from another machine and keep only fields that belong in memory. */
export function parseImportedEntry(value: unknown): ImportedEntry | undefined {
  if (!isImportedEntry(value)) return;
  const { kind, text, date, receipt, origin } = value;
  if (!origin) return { kind, text, date, receipt };
  const { source, conversation, message, title, project, forkedFrom } = origin;
  return { kind, text, date, receipt, origin: { source, conversation, message, title,
    ...project !== undefined && { project }, ...forkedFrom !== undefined && { forkedFrom } } };
}

/** Unlike a raw transcript, a parsed selection must be readable in full. Never stage a partial import. */
async function readEntries(path: string, entries: ImportedEntry[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  let n = 0, partial = '';
  const append = (line: string) => {
    n++;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) return;
    let value: unknown;
    try { value = JSON.parse(line); } catch { value = undefined; }
    const entry = parseImportedEntry(value);
    if (!entry) throw new Error(`Invalid imported entry at ${path}:${n}`);
    entries.push(entry);
  };
  // Only LF ends a JSONL record. U+2028 and U+2029 are valid inside JSON strings.
  for await (const chunk of createReadStream(path, { encoding: 'utf8', signal })) {
    const lines: string[] = chunk.split('\n');
    lines[0] = partial + lines[0];
    partial = lines.pop()!;
    for (const line of lines) append(line);
  }
  if (partial) append(partial);
}

/** What the chosen conversations, read in the order given, bring that memory doesn't have yet: `staged` is it with a note ahead of each
 * conversation (what an import stages), `added` its messages without the notes, `skipped` those memory has, `warnings` what couldn't be read. */
export async function select(memory: Memory, conversations: readonly Conversation[], signal?: AbortSignal,
  { reading, parsed }: { reading?: (i: number, c: Conversation) => void; parsed?: ParsedImport | string } = {}) {
  const entries: ImportedEntry[] = [], warnings: string[] = [];
  const collect = (batch: Pick<ParsedImport, 'entries' | 'warnings'>) => {
    // One at a time: a spread of a huge conversation would pass more arguments than a call takes.
    for (const entry of batch.entries) entries.push(entry);
    for (const warning of batch.warnings) warnings.push(warning);
  };
  for (const [i, c] of conversations.entries()) {
    reading?.(i, c);
    collect(await readConversation(c, signal));
  }
  // Local conversations win ties, then parsed picks in the order supplied.
  if (typeof parsed === 'string') await readEntries(parsed, entries, signal);
  else if (parsed) collect(parsed);
  const { added, skipped } = deduplicate(memory.entries(), entries);
  return { added: added.length, skipped, staged: withNotes(added), warnings };
}

export interface ImportEstimate { bytes: number; tokens: number; summaries: number; longLeaves: number; merges: number }
/** The text an import sends the compactor (rebuild indexes the existing log again; each message at most SOURCE characters, as Memory
 * sends it), as rough source tokens, how many new summary nodes it builds, and how many of them call the compactor: `longLeaves`, unbuilt
 * messages over NODE bytes, and `merges`, unbuilt merges whose two lines, flattened and joined, exceed NODE bytes (shorter ones are kept
 * as they are, for free). A compactor's line is taken to be NODE bytes, about what it writes; retries add variance. */
export function estimate(memory: Memory, staged: readonly ImportedEntry[], mode: ImportMode): ImportEstimate {
  const existing = memory.entries(), plan = planImport(existing, staged, mode, copyKeys(existing, staged).key);
  if (!plan) return { bytes: 0, tokens: 0, summaries: 0, longLeaves: 0, merges: 0 };
  // In append mode the existing tree stays: its nodes are free and their saved sizes feed the merges above them.
  const built = (part: Part) => mode === 'append' ? memory.node(part) : undefined;
  let size = 0, longLeaves = 0, merges = 0, summaries = 0;
  // Each node's line bytes, flattened as a merge sends them (saved sizes already are), level by level, as Memory.build() would leave them.
  let level = plan.entries.map(e => {
    const node = built({ l: 0, i: e.i });
    if (node) return node.size;
    summaries++;
    size += bytes(cap(e.text, SOURCE));
    // A message is at least as many bytes as characters: a long paste needs no encoding to be known long.
    const source = e.text.length <= NODE && `${head(e)}: ${e.text}`;
    if (source && bytes(source) <= NODE) return bytes(flat(source));
    longLeaves++;
    return NODE;
  });
  for (let l = 1; level.length > 1; l++) {
    level = Array.from({ length: Math.floor(level.length / 2) }, (_, i) => {
      const node = built({ l, i });
      if (node) return node.size;
      summaries++;
      // A merge sends its halves' lines flattened, and the compactor keeps one within NODE bytes as it is.
      const source = level[2 * i] + 1 + level[2 * i + 1];
      if (source <= NODE) return source;
      merges++;
      return NODE;
    });
  }
  return { bytes: size, tokens: Math.ceil(size / 4), summaries, longLeaves, merges };
}

/** What importing `conversations` into a profile would bring, for an app's footer before anything starts. Reads the profile's memory and the
 * sources, writes nothing (docs/import.md, Cost). */
export async function previewImport(profileDirectory: string, conversations: readonly Conversation[], signal?: AbortSignal, parsed?: ParsedImport) {
  const memory = await readMemory(memoryDirectory(profileDirectory));
  const { added, skipped, staged, warnings } = await select(memory, conversations, signal, { parsed });
  return { conversations: conversations.length + (parsed?.conversations ?? 0), added, skipped, warnings, memory: { messages: memory.root.length, summaries: memory.tree.size },
    append: estimate(memory, staged, 'append'), rebuild: estimate(memory, staged, 'rebuild') };
}
export type ImportPreview = Awaited<ReturnType<typeof previewImport>>;

/** An app's choice: conversations from one or several sources, in one run. `chatgpt` is the path `scanChatGPT` read, which the Pi that
 * runs the import reads again for the conversations' contents: they stay out of the request. `entries` is a local JSONL file of additional
 * `ImportedEntry` records from `readConversation`, without conversation notes. `model` overrides the profile's compactor
 * just for this import, without changing `config.json`. */
export interface ImportSelection { conversations: Conversation[]; mode: ImportMode; chatgpt?: string; entries?: string; model?: ModelChoice }
const isConversation = (c: unknown): c is Conversation => record(c) && SOURCES.some(s => s === c.source)
  && ['id', 'file', 'title', 'project', 'date'].every(k => typeof c[k] === 'string') && Number.isSafeInteger(c.size);
/** An app's selection as the profile socket carries it, checked. */
export function parseSelection(text: string): ImportSelection {
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  if (!record(value) || !Array.isArray(value.conversations) || !value.conversations.every(isConversation)
    || value.mode !== 'append' && value.mode !== 'rebuild'
    || value.chatgpt !== undefined && typeof value.chatgpt !== 'string'
    || value.entries !== undefined && (typeof value.entries !== 'string' || !value.entries)
    || value.model !== undefined && !isModelChoice(value.model)) throw new Error('Invalid import selection');
  return {
    conversations: value.conversations.map(({ source, id, file, title, project, date, size }) => ({ source, id, file, title, project, date, size })),
    mode: value.mode,
    ...typeof value.chatgpt === 'string' && { chatgpt: value.chatgpt },
    ...typeof value.entries === 'string' && { entries: value.entries },
    ...value.model && { model: { provider: value.model.provider, model: value.model.model, thinking: value.model.thinking } },
  };
}
/** What an app's selection stages in `memory`, as the terminal picker's would: refuses when nothing is new. ChatGPT conversations get
 * their contents from the export again; one no longer in it is left out. */
export async function stageSelection(memory: Memory, { conversations, mode, chatgpt, entries, model }: ImportSelection, signal?: AbortSignal) {
  let chosen = conversations;
  if (chosen.some(c => c.source === 'chatgpt')) {
    if (!chatgpt) throw new Error('ChatGPT conversations need the export path they were scanned from.');
    const exported = new Map((await scanChatGPT(chatgpt, signal)).conversations.map(c => [c.id, c]));
    chosen = chosen.flatMap(c => c.source !== 'chatgpt' ? [c] : exported.get(c.id) ?? []);
  }
  const { added, skipped, staged } = await select(memory, chosen, signal, { parsed: entries });
  if (!added) throw new Error(`Nothing new to import (${skipped} messages already present).`);
  return { entries: staged, mode, skipped, ...model && { model } };
}
