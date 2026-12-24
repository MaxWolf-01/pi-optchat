import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { record } from '../core/cache.ts';
import { bytes, type Kind, type Origin } from '../core/memory.ts';
import type { ImportedEntry } from '../core/import.ts';
import { historical, t3Prompt, type Prompt } from './t3.ts';
import { parseSkillBlocks } from '../skill-tokens.ts';
export type { ImportedEntry };

/** The histories Pi's OptChat imports, as their entries' `origin.source`. */
export const SOURCES = ['claude', 'claude-memory', 'codex', 'pi', 'chatgpt'] as const;
export type Source = typeof SOURCES[number];
export interface Conversation {
  source: Source; id: string; file: string; title: string; project: string; date: string; size: number;
  exported?: Record<string, unknown>;
}
export interface Scan { conversations: Conversation[]; warnings: string[]; note?: string }
const exec = promisify(execFile);
const string = (v: unknown) => typeof v === 'string' ? v : undefined;
const codexSubagent = (metadata: Record<string, unknown>) => metadata.source === 'subagent'
  || record(metadata.source) && 'subagent' in metadata.source;
const missingSource = (error: unknown) => record(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
const missingWarning = (file: string) => `${file}: source file is no longer available; conversation skipped. Rescan to retry if it returns.`;
const zoneless = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;
// A time without a zone is UTC, not the machine's zone. A number above 1e11 is milliseconds (1e11 seconds is the year 5138).
export function timestamp(value: unknown, fallback: string): string {
  const time = typeof value === 'number' ? (value > 1e11 ? value : value * 1000) : typeof value === 'string' ? Date.parse(value.trim().replace(zoneless, '$1T$2Z')) : NaN;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join('\n');
  if (!record(value)) return '';
  if (['thinking', 'redacted_thinking', 'reasoning', 'encrypted_content'].includes(String(value.type))) return '';
  if (typeof value.text === 'string') return value.text;
  if (['image', 'image_url', 'input_image', 'image_asset_pointer'].includes(String(value.type ?? value.content_type))) return '[image attachment; image bytes are not imported]';
  if (value.content !== undefined) return text(value.content);
  if (value.parts !== undefined) return text(value.parts);
  if (typeof value.content_type === 'string') return `[${value.content_type} attachment; binary content is not imported]`;
  return '';
}
/**
 * Claude Code logs slash commands, `!` shell commands, and their local output as user messages. Returns undefined
 * for anything else, '' for output to drop, or what the user typed (`/name args`, `/name`, `!command`).
 */
function claudeCommand(content: string): string | undefined {
  const s = content.trimStart();
  if (/^<(local-command|bash)-(stdout|stderr)>/.test(s)) return '';
  const shell = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(s)?.[1].trim();
  if (shell !== undefined) return shell && `!${shell}`;
  if (!/^<command-(name|message|args)>/.test(s)) return undefined;
  const name = /<command-name>([^<]*)<\/command-name>/.exec(s)?.[1].trim(), args = /<command-args>([\s\S]*?)<\/command-args>/.exec(s)?.[1].trim();
  return name ? `${name} ${args ?? ''}`.trimEnd() : '';
}
/** Claude logs background reports and agent traffic with the same role as a typed message.
 * Older transcripts lack the origin, but may have the notification envelope or its summary. */
function claudePrompt(raw: string, origin: unknown): Prompt | undefined {
  const sender = record(origin) ? origin.kind : undefined;
  const notification = /^<task-notification>([\s\S]*?)<\/task-notification>/.exec(raw.trimStart())?.[1];
  const plain = /^(?:Background (?:task|command)|Agent) "[^\n]+" (?:completed|failed|was stopped)\b/.test(raw);
  if (sender !== 'human' && (sender || notification !== undefined || plain)) {
    if (notification === undefined) return { kind: 'work', text: raw };
    const id = /<task-id>([\s\S]*?)<\/task-id>/.exec(notification)?.[1].trim();
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(notification)?.[1].trim();
    const result = /<result>([\s\S]*?)<\/result>/.exec(notification)?.[1].trim();
    const report = [summary, result].filter(Boolean).join('\n\n') || notification.trim();
    return { kind: 'work', text: id && report ? `[${id}] ${report}` : report };
  }
  return t3Prompt(claudeCommand(raw) ?? raw);
}

function claudeTitle(v: Record<string, unknown>): string | undefined {
  if (v.isMeta || v.isCompactSummary || v.forkedFrom) return;
  const q = v.type === 'attachment' ? v.attachment : undefined;
  if (record(q) && q.type === 'queued_command' && q.commandMode === 'prompt' && !q.isMeta) {
    const prompt = claudePrompt(text(q.prompt), q.origin);
    return prompt?.kind === 'user' ? prompt.text : undefined;
  }
  const m = v.message;
  if (v.type !== 'user' || !record(m) || m.role !== 'user') return;
  const parts = Array.isArray(m.content) ? m.content.filter(b => record(b) && b.type === 'text') : [m.content];
  for (const part of parts) {
    const prompt = claudePrompt(text(part), v.origin);
    if (prompt?.kind === 'user' && !prompt.text.startsWith('[Request interrupted by user')) return prompt.text;
  }
}
/**
 * Context Codex injects as user messages, as codex-rs recognizes it (core/src/context/contextual_user_message.rs).
 * Codex matches marked fragments ignoring case, but the `<external_…>` context, the internal-context source and the warnings exactly.
 */
const CODEX_MARKED = /^(?:# AGENTS\.md instructions[\s\S]*<\/INSTRUCTIONS>|<(environment_context|user_shell_command|turn_aborted|subagent_notification|skill|agent_message_board_notification|recommended_plugins|goal_context)>[\s\S]*<\/\1>|<hook_prompt hook_run_id="[^"]+">[\s\S]*<\/hook_prompt>)$/i;
const CODEX_EXACT = /^(?:<external_([^>]+)>[\s\S]*<\/external_\1>|<codex_internal_context source="[a-z][a-z0-9_]*">[\s\S]*<\/codex_internal_context>|Warning: apply_patch was requested via [\s\S]*Use the apply_patch tool instead of exec_command\.|Warning: (?:Your account was flagged for potentially high-risk cyber activity|The maximum number of unified exec processes you can keep open is)[\s\S]*)$/;
/** What the user typed in a Codex message: every part except the context Codex injected. */
const codexPrompt = (content: unknown) => t3Prompt((Array.isArray(content) ? content : [content]).map(text)
  .filter(piece => piece && !CODEX_MARKED.test(piece.trim()) && !CODEX_EXACT.test(piece.trim()) && !historical(piece)).join('\n'));
/**
 * Pi and OMP write the same session format: an id/parentId tree in file order. OMP injects reminders and nudges as user
 * messages it attributes to the agent; the user typed everything else.
 */
const piTyped = (m: Record<string, unknown>) => m.role === 'user' && m.attribution !== 'agent' && m.synthetic !== true;
/** OptChat writes `optchat.*` entries into every session it runs; those messages are already in a profile's memory. */
const optchatEntry = (v: Record<string, unknown>) => v.type === 'custom' && String(v.customType).startsWith('optchat.');
/**
 * Where each source keeps its history under `home`: Pi's sessions (in Pi's agent directory, which PI_CODING_AGENT_DIR moves when `home`
 * is the user's own), then OMP's, its default profile in ~/.omp/agent/sessions and others in ~/.omp/profiles/<name>/agent/sessions. An app
 * passes another `home` to scan a test's folder instead of the user's. `scanClaudeMemories` takes the one Claude Code root.
 */
export async function historyRoots(source: 'claude' | 'claude-memory' | 'codex' | 'pi', home = homedir()): Promise<string[]> {
  if (source === 'claude' || source === 'claude-memory') return [join(home, '.claude/projects')];
  if (source === 'codex') return [join(home, '.codex/sessions'), join(home, '.codex/archived_sessions')];
  const profiles = join(home, '.omp/profiles');
  const entries = await readdir(profiles, { withFileTypes: true }).catch(error => {
    if (missingSource(error)) return [];
    throw error;
  });
  const named = entries.filter(e => e.isDirectory()).map(e => join(profiles, e.name, 'agent/sessions')).sort();
  // As Pi's getAgentDir finds it, without loading Pi.
  const agent = home === homedir() && process.env.PI_CODING_AGENT_DIR ? process.env.PI_CODING_AGENT_DIR.replace(/^~(?=$|[\\/])/, home) : join(home, '.pi/agent');
  return [join(agent, 'sessions'), join(home, '.omp/agent/sessions'), ...named];
}
/** What the user typed for a Pi or OMP session message, or undefined for anything they did not type. */
function piUserText(v: Record<string, unknown>): string | undefined {
  // OMP records `/skill:name args` as its own message, holding the skill's body. Newer versions keep the whole typed prompt;
  // older ones only the name and what followed it.
  if (v.type === 'custom_message' && v.customType === 'skill-prompt' && v.attribution === 'user' && record(v.details) && typeof v.details.name === 'string')
    return string(v.details.prompt)?.trim() || `/skill:${v.details.name} ${string(v.details.args) ?? ''}`.trimEnd();
  const m = v.type === 'message' ? v.message : undefined;
  if (!record(m)) return undefined;
  // Pi expands `/skill:name args` into the skill's body followed by the args. Since OptChat sessions are skipped during
  // discovery, a single leading `<skill>` block always preserves Pi's native `/skill:<name> <args>` interpretation.
  if (piTyped(m)) {
    const typed = text(m.content), skills = parseSkillBlocks(typed);
    if (!skills) return typed;
    const rest = skills.body.trim();
    if (skills.names.length === 1) return `/skill:${skills.names[0]} ${rest}`.trimEnd();
    return rest || skills.names.map(name => `/skill:${name}`).join(' ');
  }
  // `!cmd` and `$code` the user ran: the command as typed, never its output. `!!` and `$$` kept them from the model, so they stay out.
  if (m.excludeFromContext === true) return undefined;
  if (m.role === 'bashExecution' && typeof m.command === 'string') return `!${m.command}`;
  if (m.role === 'pythonExecution' && typeof m.code === 'string') return `$${m.code}`;
  return undefined;
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
/** Resumed Claude sessions keep the UUID; side chats assign a new one per copy. Resolve
 * the whole selection together: a fork of a fork may arrive before either ancestor. */
export function copyKeys(existing: readonly ImportedEntry[], incoming: readonly ImportedEntry[]) {
  const parents = new Map<string, string>();
  for (const batch of [existing, incoming]) for (const { origin } of batch) {
    if (origin?.source === 'claude' && origin.forkedFrom) parents.set(origin.message, origin.forkedFrom);
  }
  // Resolve paths once, retaining distance as well as the root. If only a fork and its
  // child were picked, keeping the fork preserves the link to the missing original.
  const depths = new Map<string, number>();
  for (const child of parents.keys()) {
    if (depths.has(child)) continue;
    const path = new Set<string>();
    let id = child;
    while (parents.has(id) && !depths.has(id) && !path.has(id)) { path.add(id); id = parents.get(id)!; }
    const root = parents.get(id) ?? id;
    let depth = path.size + (depths.get(id) ?? 0);
    for (const step of path) { parents.set(step, root); depths.set(step, depth--); }
  }
  const depth = ({ origin }: ImportedEntry) => origin?.source === 'claude' ? depths.get(origin.message) ?? 0 : 0;
  const key = ({ origin, kind, text }: ImportedEntry) => {
    if (origin?.source !== 'claude' || origin.message.startsWith('line:')) return;
    // Older imports kept the raw slash-command wrapper. Changed text still counts as a new version.
    return JSON.stringify([parents.get(origin.message) ?? origin.message, kind, claudeCommand(text) || text]);
  };
  return { key, depth };
}
function imported(c: Conversation, id: string, kind: Kind, content: string, date: string, identity = content): ImportedEntry | undefined {
  if (!content.trim()) return undefined;
  // Text provenance survives compression. Stable per-message receipts survive moved files and repeated exports.
  // Memory shows the message as `[IMP <day>]` from its origin and date; its conversation's note says where it came from (#201).
  const origin: Origin = { source: c.source, conversation: c.id, message: id, title: c.title, project: c.project };
  return { kind, date, origin, text: content,
    // A Pi or OMP fork copies the earlier entries, ids and dates included, into a new session, so the session id stays out.
    receipt: `import:${digest(JSON.stringify(c.source === 'pi' ? [c.source, id, kind, date, identity] : [c.source, c.id, id, kind, identity]))}` };
}
async function* jsonLines(file: string, warnings: string[], limit = Infinity, signal?: AbortSignal) {
  const stream = createReadStream(file, { encoding: 'utf8', signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let n = 0;
  try {
    for await (const line of lines) {
      n++; if (!line.trim()) continue;
      try { const value: unknown = JSON.parse(line); if (record(value)) yield { value, line: n }; }
      catch { warnings.push(`${file}:${n}: invalid JSON record skipped`); }
      if (n >= limit) break;
    }
  } finally { lines.close(); stream.destroy(); }
}
async function filesUnder(path: string, accept: (name: string) => boolean, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const entries = await readdir(path, { withFileTypes: true }).catch(error => {
    if (record(error) && error.code === 'ENOENT') return [];
    throw error;
  });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) files.push(...await filesUnder(join(path, entry.name), accept, signal));
    else if (entry.isFile() && accept(entry.name)) files.push(join(path, entry.name));
  }
  return files.sort();
}
export async function scanLocal(source: 'claude' | 'codex' | 'pi', roots?: string[], signal?: AbortSignal): Promise<Scan> {
  const folders = roots ?? await historyRoots(source);
  const conversations: Conversation[] = [], warnings: string[] = [];
  let underOptChat = 0;
  // Claude workflow journals contain orchestration events, not conversation messages.
  for (const folder of folders) for (const file of await filesUnder(folder, n => n.endsWith('.jsonl') && !(source === 'claude' && n === 'journal.jsonl'), signal)) {
    signal?.throwIfAborted();
    // Import user conversations, not separate delegated runs (including Claude's older flat layout).
    if (source === 'claude' && (relative(folder, dirname(file)).split(/[\\/]/).includes('subagents') || basename(file).startsWith('agent-'))) continue;
    // OMP keeps a session's subagent and advisor logs in a folder named after the session, below the project folder.
    if (source === 'pi' && relative(folder, file).split(/[\\/]/).length > 2) continue;
    try {
      const info = await stat(file);
      let id = basename(file, '.jsonl'), project = dirname(file), date = info.mtime.toISOString(), title = '';
      // OMP's own title: a first line it rewrites on rename, else the header's.
      let named = '', renamed = '';
      let sidechain = false;
      for await (const { value: v, line } of jsonLines(file, warnings, source === 'codex' ? 60 : Infinity, signal)) {
        // Sidechain and OptChat markers can appear late. A side chat's own question can also follow a long copied history.
        if (source === 'claude' && v.isSidechain === true) { sidechain = true; break; }
        if (source === 'pi' && optchatEntry(v)) { sidechain = true; underOptChat++; break; }
        // Pi's `/name` can come at any point; the latest wins.
        if (source === 'pi' && v.type === 'session_info') renamed = string(v.name)?.trim() || renamed;
        if (line > 60 && (source !== 'claude' || title)) continue;
        if (source === 'codex' && v.type === 'session_meta' && record(v.payload)) {
          if (codexSubagent(v.payload)) { sidechain = true; break; }
          id = string(v.payload.id) ?? id; project = string(v.payload.cwd) ?? project; date = timestamp(v.payload.timestamp ?? v.timestamp, date);
        }
        if (source === 'claude' && line <= 60) {
          id = string(v.sessionId) ?? id;
          project = string(v.cwd) ?? project;
          if (v.type === 'custom-title' || v.type === 'ai-title') title = string(v.customTitle ?? v.aiTitle) ?? title;
        }
        if (source === 'pi') {
          if (v.type === 'title' && line === 1) named = string(v.title) ?? named;
          else if (v.type === 'session') {
            id = string(v.id) ?? id; project = string(v.cwd) ?? project; date = timestamp(v.timestamp, date);
            if (!named) named = string(v.title) ?? '';
          }
        }
        if (title) continue;
        const m = v.type === 'response_item' ? v.payload : undefined;
        const prompt = source === 'codex' && record(m) && m.role === 'user' ? codexPrompt(m.content) : undefined;
        const first = source === 'pi' ? piUserText(v) : source === 'claude' ? claudeTitle(v)
          : prompt?.kind === 'user' ? prompt.text : undefined;
        if (first?.trim()) {
          title = first.replace(/\s+/g, ' ').slice(0, 110);
          date = timestamp(v.timestamp, date);
        }
      }
      if (sidechain) continue;
      conversations.push({ source, file, id, project, date, title: renamed || named || title || id, size: info.size });
    } catch (error) {
      signal?.throwIfAborted();
      if (!missingSource(error)) throw error;
      warnings.push(missingWarning(file));
    }
  }
  return { conversations: conversations.sort((a, b) => b.date.localeCompare(a.date)), warnings,
    note: underOptChat ? `${underOptChat} session${underOptChat === 1 ? '' : 's'} ran under OptChat and ${underOptChat === 1 ? 'is' : 'are'} already in a profile's memory; skipped.` : undefined };
}
/**
 * Lists a ZIP, or reads one member, with the system's own tool, which checks CRCs and handles ZIP64: `unzip` on macOS and
 * Linux, and on Windows the bsdtar in System32 since Windows 10 (by full path, because Git's GNU tar on PATH can't read ZIP).
 */
async function unzip(zip: string, member?: string, signal?: AbortSignal) {
  const windows = process.platform === 'win32';
  const tool = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'unzip';
  const args = member === undefined ? (windows ? ['-tf', zip] : ['-Z1', zip]) : windows ? ['-xOf', zip, member] : ['-p', zip, member];
  try { return (await exec(tool, args, { signal, maxBuffer: member === undefined ? 10_000_000 : 1_000_000_000, windowsHide: true })).stdout; }
  catch (error) {
    if (signal?.aborted || !record(error)) throw error;
    // unzip opens with a `[file]` line and wraps its message, so keep the first sentence after it.
    const said = string(error.stderr)?.split(/\r?\n/).filter(line => !line.trim().startsWith('[')).join(' ').replace(/\s+/g, ' ').trim();
    const reason = error.code === 'ENOENT' ? `${tool} was not found` : said?.match(/^.*?[.!](?=\s|$)/)?.[0] ?? (said?.slice(0, 200) || String(error.message));
    throw new Error(`Could not read ${member === undefined ? zip : `${member} in ${zip}`}: ${reason.replace(/[.!]$/, '')}. Extract the ZIP and select the folder instead.`);
  }
}
export async function scanChatGPT(input: string, signal?: AbortSignal): Promise<Scan> {
  const path = resolve(input.startsWith('~/') ? join(homedir(), input.slice(2)) : input);
  const info = await stat(path);
  const documents: { file: string; content: string }[] = [];
  const accept = (name: string) => /^conversations(?:[-_]?\d+)?\.json$/i.test(basename(name));
  if (info.isDirectory()) {
    for (const file of await filesUnder(path, accept, signal)) documents.push({ file, content: await readFile(file, { encoding: 'utf8', signal }) });
  } else if (path.toLowerCase().endsWith('.zip')) {
    for (const name of (await unzip(path, undefined, signal)).split(/\r?\n/).filter(accept))
      documents.push({ file: `${path}:${name}`, content: await unzip(path, name, signal) });
  } else documents.push({ file: path, content: await readFile(path, { encoding: 'utf8', signal }) });
  if (!documents.length) throw new Error('No conversations.json or numbered conversation JSON files found. Select a ChatGPT export ZIP, extracted folder, or JSON file.');
  const conversations: Conversation[] = [], warnings: string[] = [];
  for (const doc of documents) {
    const data: unknown = JSON.parse(doc.content);
    if (!Array.isArray(data)) throw new Error(`${doc.file}: expected an array of exported ChatGPT conversations.`);
    for (const value of data) {
      if (!record(value) || !record(value.mapping) || typeof (value.id ?? value.conversation_id) !== 'string') {
        warnings.push(`${doc.file}: unrecognized conversation skipped`); continue;
      }
      const id = String(value.id ?? value.conversation_id);
      conversations.push({ source: 'chatgpt', id, file: doc.file, title: string(value.title) ?? id,
        project: 'ChatGPT', date: timestamp(value.create_time, info.mtime.toISOString()), size: bytes(JSON.stringify(value)), exported: value });
    }
  }
  return { conversations: conversations.sort((a, b) => b.date.localeCompare(a.date)), warnings };
}

/** Claude Code auto memory: one note per topic file. MEMORY.md is only an index of those files. */
export async function scanClaudeMemories(root = join(homedir(), '.claude/projects'), signal?: AbortSignal): Promise<Scan> {
  const conversations: Conversation[] = [], warnings: string[] = [];
  const dirs = await readdir(root, { withFileTypes: true }).catch(error => { if (missingSource(error)) return []; throw error; });
  for (const dir of dirs.filter(d => d.isDirectory()).map(d => d.name).sort()) {
    signal?.throwIfAborted();
    const folder = join(root, dir, 'memory');
    const files = (await readdir(folder, { withFileTypes: true }).catch(error => { if (missingSource(error)) return []; throw error; }))
      .filter(f => f.isFile() && f.name.endsWith('.md') && f.name !== 'MEMORY.md').map(f => f.name).sort();
    if (!files.length) continue;
    const project = await claudeProject(join(root, dir), dir, signal);
    for (const name of files) {
      const file = join(folder, name);
      try {
        const [info, content] = await Promise.all([stat(file), readFile(file, { encoding: 'utf8', signal })]);
        const { fields } = frontmatter(content);
        conversations.push({ source: 'claude-memory', id: `${dir}/${name}`, file, project, size: info.size,
          title: fields.get('name') ?? basename(name, '.md'), date: memoryDate(fields, info.mtime) });
      } catch (error) {
        signal?.throwIfAborted();
        if (!missingSource(error)) throw error;
        warnings.push(`${file}: memory file is no longer available; skipped.`);
      }
    }
  }
  return { conversations: conversations.sort((a, b) => b.date.localeCompare(a.date)), warnings };
}
/** Claude names project folders after the launch directory with every other character replaced by '-'. Recover it from a transcript. */
async function claudeProject(folder: string, name: string, signal?: AbortSignal): Promise<string> {
  const transcripts = (await readdir(folder)).filter(f => f.endsWith('.jsonl')).sort();
  for (const transcript of transcripts) {
    try {
      for await (const { value } of jsonLines(join(folder, transcript), [], 60, signal)) {
        const cwd = string(value.cwd);
        if (cwd && cwd.replace(/[^a-zA-Z0-9]/g, '-') === name) return cwd;
      }
    } catch (error) { signal?.throwIfAborted(); if (!missingSource(error)) throw error; }
  }
  return name; // Transcripts can be cleaned up while memory remains.
}
function frontmatter(content: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  const fields = new Map<string, string>();
  const lines = match ? match[1].split(/\r?\n/) : [];
  for (let i = 0; i < lines.length; i++) {
    // Newer files nest type/modified under `metadata:`; the first occurrence of each key wins.
    const m = /^(\s*)([A-Za-z]+):\s*(.+?)\s*$/.exec(lines[i]);
    if (!m) continue;
    let value: string;
    if (/^[>|][+-]?\d?$/.test(m[3])) { // A folded or literal block is the indented lines after the key.
      let end = i + 1;
      while (end < lines.length && (!lines[end].trim() || lines[end].search(/\S/) > m[1].length)) end++;
      value = lines.slice(i + 1, end).map(line => line.trim()).join(m[3].startsWith('>') ? ' ' : '\n').trim();
      i = end - 1;
    } else value = unquote(m[3]);
    if (value && !fields.has(m[2])) fields.set(m[2], value);
  }
  return { fields, body: match ? content.slice(match[0].length) : content };
}
function unquote(value: string): string {
  if (value.startsWith('"')) { try { const parsed: unknown = JSON.parse(value); if (typeof parsed === 'string') return parsed; } catch { /* plain text */ } }
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}
// Claude can edit the note without bumping metadata.modified. Both dates are UTC ISO strings.
function memoryDate(fields: Map<string, string>, mtime: Date) {
  const file = mtime.toISOString(), modified = timestamp(fields.get('modified'), file);
  return modified > file ? modified : file;
}
async function readClaudeMemory(c: Conversation, signal?: AbortSignal): Promise<{ entries: ImportedEntry[]; warnings: string[] }> {
  let content: string, modified: Date;
  try { [content, { mtime: modified }] = await Promise.all([readFile(c.file, { encoding: 'utf8', signal }), stat(c.file)]); } catch (error) {
    signal?.throwIfAborted();
    if (!missingSource(error)) throw error;
    return { entries: [], warnings: [`${c.file}: memory file is no longer available; skipped.`] };
  }
  const { fields, body } = frontmatter(content);
  if (!body.trim()) return { entries: [], warnings: [] };
  const one = (s: string) => s.replace(/\s+/g, ' ').trim();
  const name = one(fields.get('name') ?? c.title), type = fields.get('type'), description = fields.get('description');
  // The whole file is the identity, so an edited memory arrives as a newer note and an unchanged one is skipped.
  const hash = digest(content);
  // Date the note from this read, not the earlier scan, in case Claude edited the file meanwhile.
  const date = memoryDate(fields, modified);
  return { warnings: [], entries: [{ kind: 'note', date,
    origin: { source: c.source, conversation: c.id, message: hash.slice(0, 16), title: name, project: c.project },
    text: `[Claude Code memory · project ${c.project}${type ? ` · type ${one(type)}` : ''} · ${name}]\n${description ? one(description) + '\n\n' : ''}${body.trim()}`,
    receipt: `import:${digest(JSON.stringify([c.source, c.id, hash]))}` }] };
}

/** Entries of a Pi or OMP session that are not on the path from its last entry back to the root: branches left by a rewind. */
async function rewound(file: string, signal?: AbortSignal): Promise<Set<string>> {
  const parents = new Map<string, string | undefined>();
  let leaf: string | undefined;
  for await (const { value: v } of jsonLines(file, [], Infinity, signal)) {
    const id = string(v.id);
    if (v.type === 'session' || !id) continue;
    parents.set(id, string(v.parentId)); leaf = id;
  }
  // Older logs without parent links are one straight line.
  if (![...parents.values()].some(Boolean)) return new Set();
  const path = new Set<string>();
  for (let at = leaf; at && !path.has(at); at = parents.get(at)) path.add(at);
  return new Set([...parents.keys()].filter(id => !path.has(id)));
}
export async function readConversation(c: Conversation, signal?: AbortSignal): Promise<{ entries: ImportedEntry[]; warnings: string[] }> {
  signal?.throwIfAborted();
  if (c.source === 'claude-memory') return readClaudeMemory(c, signal);
  const entries: ImportedEntry[] = [], warnings: string[] = [];
  const add = (id: string, kind: Kind, value: string, date: string, identity = value) => { const entry = imported(c, id, kind, value, date, identity); if (entry) entries.push(entry); };
  if (c.source === 'chatgpt') {
    const mapping = c.exported?.mapping;
    if (!record(mapping)) throw new Error('ChatGPT conversation has no message mapping.');
    // Include every branch once. Parent-first traversal handles missing child timestamps.
    const nodes = Object.entries(mapping).filter((pair): pair is [string, Record<string, unknown>] => record(pair[1]));
    nodes.sort((a, b) => timestamp(record(a[1].message) ? a[1].message.create_time : undefined, c.date)
      .localeCompare(timestamp(record(b[1].message) ? b[1].message.create_time : undefined, c.date)));
    const ordered: typeof nodes = [], visited = new Set<string>();
    for (const first of nodes) {
      const chain: typeof nodes = [], inChain = new Set<string>();
      let link: (typeof nodes)[number] | undefined = first;
      while (link && !visited.has(link[0])) {
        const [key, node]: (typeof nodes)[number] = link;
        if (inChain.has(key)) throw new Error(`${c.title}: cycle in ChatGPT conversation mapping.`);
        inChain.add(key); chain.push(link);
        const parent = typeof node.parent === 'string' ? mapping[node.parent] : undefined;
        link = typeof node.parent === 'string' && record(parent) ? [node.parent, parent] : undefined;
      }
      for (const done of chain.reverse()) { visited.add(done[0]); ordered.push(done); }
    }
    const selected = new Set<string>();
    let cursor = string(c.exported?.current_node);
    const hasSelectedBranch = !!cursor;
    while (cursor && !selected.has(cursor)) {
      const node = mapping[cursor]; if (!record(node)) break;
      selected.add(cursor); cursor = string(node.parent);
    }
    const dates = new Map<string, string>();
    // For legacy exports without final/end_turn markers, exclude replies followed by
    // more assistant/tool work before the next user message, on the same branch.
    const intermediate = new Set<string>();
    for (const [, node] of ordered) {
      if (!record(node.message) || !record(node.message.author) || !['assistant', 'tool'].includes(String(node.message.author.role))) continue;
      let parent = string(node.parent);
      while (parent) {
        const ancestor = mapping[parent]; if (!record(ancestor)) break;
        if (record(ancestor.message) && record(ancestor.message.author) && ancestor.message.author.role === 'user') break;
        if (intermediate.has(parent)) break;
        intermediate.add(parent); parent = string(ancestor.parent);
      }
    }
    for (const [key, node] of ordered) {
      signal?.throwIfAborted();
      const m = node.message;
      const date = timestamp(record(m) ? m.create_time : undefined, dates.get(String(node.parent)) ?? c.date);
      dates.set(key, date);
      if (!record(m) || !record(m.author) || !['user', 'assistant'].includes(String(m.author.role))) continue;
      if (m.channel === 'analysis' || m.channel === 'commentary'
        || m.recipient && m.recipient !== 'all'
        || record(m.content) && ['thoughts', 'reasoning', 'reasoning_recap'].includes(String(m.content.content_type))) continue;
      const kind = m.author.role === 'user' ? 'user' : 'talk';
      if (kind === 'talk' && (m.status && m.status !== 'finished_successfully'
        || m.end_turn === false || m.channel !== 'final' && m.end_turn !== true && intermediate.has(key))) continue;
      const content = text(m.content); if (!content) continue;
      const branch = hasSelectedBranch ? selected.has(key) ? 'selected branch at export' : 'alternate branch, not the selected outcome' : 'branch selection unavailable';
      add(string(m.id) ?? key, kind, `[message ${key}; parent ${String(node.parent ?? 'root')}; ${branch}${m.recipient ? `; recipient ${String(m.recipient)}` : ''}]\n${content}`, date, content);
    }
    if (hasSelectedBranch) {
      const snapshot = timestamp(c.exported?.update_time, c.date);
      add('export:selected-branch', 'note', `Selected ChatGPT branch in the ${snapshot} export snapshot ends at message ${String(c.exported?.current_node)}. Other branches are alternatives.`, snapshot);
    }
  } else {
    const forks = new Map<string, string>();
    let pending: ImportedEntry[] = [], queued: ImportedEntry[] = [];
    const finish = () => { entries.push(...pending, ...queued); pending = []; queued = []; };
    // A rewritten prompt still hashes its original role, block id and unmodified content.
    const promptEntry = (id: string, raw: string, date: string, prompt?: Prompt) => {
      if (!prompt) return;
      const entry = imported(c, id, 'user', prompt.text, date, raw);
      return entry && { ...entry, kind: prompt.kind };
    };
    const assistant = (parts: { id: string; content: string }[], date: string, final: boolean) => {
      pending = parts.flatMap(part => {
        const entry = imported(c, part.id, 'talk', part.content, date);
        return entry ? [entry] : [];
      });
      if (final) finish();
    };
    try {
      const offPath = c.source === 'pi' ? await rewound(c.file, signal) : new Set<string>();
      for await (const { value: v, line } of jsonLines(c.file, warnings, Infinity, signal)) {
        const date = timestamp(v.timestamp, c.date);
        // Context replay and compaction scaffolding are not new user requests.
        if (c.source === 'claude' && v.type === 'system' && v.subtype === 'compact_boundary') { pending = []; continue; }
        if (c.source === 'claude' && (v.isMeta === true || v.isCompactSummary === true)) continue;
        if (c.source === 'claude' && v.isSidechain === true) return { entries: [], warnings };
        if (c.source === 'claude' && typeof v.uuid === 'string' && record(v.forkedFrom) && typeof v.forkedFrom.messageUuid === 'string')
          forks.set(v.uuid, v.forkedFrom.messageUuid);
        // A message typed while Claude works is logged as an attachment and sent with the next request. Only a prompt without
        // isMeta from a human or no origin passes both of Claude Code's checks for a user's message (its display filter and X4t);
        // the rest are task and agent notifications.
        const q = c.source === 'claude' && v.type === 'attachment' ? v.attachment : undefined;
        if (record(q) && q.type === 'queued_command' && q.commandMode === 'prompt' && q.isMeta !== true
          && (q.origin === undefined || record(q.origin) && q.origin.kind === 'human')) {
          const typed = text(q.prompt), entry = promptEntry(string(v.uuid) ?? `line:${line}`, typed, date, claudePrompt(typed, q.origin));
          if (entry) queued.push(entry);
        }
        if (c.source === 'claude' && ['user', 'assistant'].includes(String(v.type)) && record(v.message)) {
          const m = v.message, id = string(v.uuid) ?? `line:${line}`;
          // Claude Code 2.1 writes the marker as a one-block text array, older versions as a string.
          if (m.role === 'user' && /^\[Request interrupted by user(?: for tool use)?\]$/.test(text(m.content))) { pending = []; queued = []; continue; }
          const blocks = Array.isArray(m.content) ? m.content : [];
          const toolActivity = blocks.some(b => record(b) && (['tool_use', 'server_tool_use', 'tool_result'].includes(String(b.type)) || String(b.type).endsWith('_tool_result')));
          if (toolActivity) pending = [];
          if (m.role === 'assistant') { entries.push(...queued); queued = []; }
          const parts = typeof m.content === 'string' ? [{ id, content: m.content }] : blocks.flatMap((b, index) => {
            if (!record(b)) return [];
            if (['text', 'image', 'image_url', 'document'].includes(String(b.type))) {
              const content = b.type === 'document' ? '[document attachment; binary content is not imported]' : text(b);
              return content ? [{ id: `${id}:${index}`, content }] : [];
            }
            if (!['tool_use', 'server_tool_use', 'tool_result', 'thinking', 'redacted_thinking', 'reasoning', 'encrypted_content'].includes(String(b.type)) && !String(b.type).endsWith('_tool_result'))
              warnings.push(`${c.file}:${line}: unsupported Claude content block ${String(b.type)} skipped`);
            return [];
          });
          if (m.role === 'user' && parts.length) {
            finish();
            for (const part of parts) {
              const entry = promptEntry(part.id, part.content, date, claudePrompt(part.content, v.origin));
              if (entry) entries.push(entry);
            }
          } else if (m.role === 'assistant') {
            const final = m.stop_reason === 'end_turn' || m.stop_reason === 'stop_sequence';
            if (toolActivity || v.isApiErrorMessage === true || m.stop_reason && !final) pending = [];
            else if (parts.length) assistant(parts, date, final);
            else if (!final) pending = [];
          }
        }
        if (c.source === 'pi') {
          const id = string(v.id) ?? `line:${line}`, typed = piUserText(v), m = v.type === 'message' ? v.message : undefined;
          // Off the path to the session's last entry: rewound, so kept for its intent but marked as not the outcome.
          const mark = (content: string) => offPath.has(id) ? `[alternate branch]\n${content}` : content;
          if (typed !== undefined) add(id, 'user', mark(typed), date, typed);
          // A turn's answer is a reply that ended on its own and calls no tool. Any other reply is work in progress.
          else if (record(m) && m.role === 'assistant' && (m.stopReason === 'stop' || m.stopReason === 'length') && Array.isArray(m.content)
            && !m.content.some(block => record(block) && block.type === 'toolCall')) m.content.forEach((block: unknown, index: number) => {
            if (record(block) && block.type === 'text') add(`${id}:${index}`, 'talk', mark(text(block)), date, text(block));
          });
        }
        if (c.source === 'codex' && v.type === 'session_meta' && record(v.payload) && codexSubagent(v.payload)) return { entries: [], warnings };
        if (c.source === 'codex' && v.type === 'event_msg' && record(v.payload)) {
          if (v.payload.type === 'task_complete') finish();
          if (['turn_aborted', 'task_started', 'task_failed'].includes(String(v.payload.type))) pending = [];
        }
        if (c.source === 'codex' && v.type === 'response_item' && record(v.payload)) {
          const m = v.payload, id = string(m.id) ?? string(m.call_id) ?? `line:${line}`;
          if (m.type === 'message' && m.role === 'user') {
            finish();
            const entry = promptEntry(id, text(m.content), date, codexPrompt(m.content));
            if (entry) entries.push(entry);
          } else if (m.type === 'message' && m.role === 'assistant') {
            if (historical(text(m.content))) continue;
            pending = [];
            const channel = m.channel ?? m.phase;
            const final = channel === 'final' || channel === 'final_answer';
            if (!channel || final) assistant([{ id, content: text(m.content) }], date, final);
          } else if (['function_call', 'custom_tool_call', 'function_call_output', 'custom_tool_call_output', 'web_search_call', 'image_generation_call', 'local_shell_call', 'agent_message'].includes(String(m.type))) pending = [];
          else if (!['message', 'reasoning'].includes(String(m.type))) { pending = []; warnings.push(`${c.file}:${line}: unsupported response item ${String(m.type)} skipped`); }
        }
      }
      finish(); // Older exports may omit explicit final markers; retain only the last text reply.
      // Keep the block index: two images can have identical timestamps and placeholder text.
      if (forks.size) for (const { origin } of entries) {
        if (!origin) continue;
        const uuid = origin.message.split(':', 1)[0], parent = forks.get(uuid);
        if (parent) origin.forkedFrom = parent + origin.message.slice(uuid.length);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (!missingSource(error)) throw error;
      // Do not stage a partial conversation if the source becomes unavailable mid-read.
      return { entries: [], warnings: [...warnings, missingWarning(c.file)] };
    }
  }
  const unique = new Map(entries.map(e => [e.receipt, e]));
  return { entries: [...unique.values()], warnings };
}
/** `added`, the messages an import adds after deduplication, with one note ahead of each conversation's, so the tree knows what it
 * was (#201). A conversation with nothing new gets none, and a memory file is a note already. The id's first 13 characters find a
 * Claude or Codex transcript by glob (Codex ids are UUIDv7: the first 8 are a coarse timestamp). */
export function withNotes(added: readonly ImportedEntry[]): ImportedEntry[] {
  const key = (o: Origin) => JSON.stringify([o.source, o.conversation]), conversations = new Map<string, ImportedEntry[]>();
  for (const e of added) if (e.origin && e.origin.source !== 'claude-memory') {
    const messages = conversations.get(key(e.origin));
    if (messages) messages.push(e); else conversations.set(key(e.origin), [e]);
  }
  return added.flatMap(e => {
    const messages = e.origin && conversations.get(key(e.origin));
    if (!e.origin || messages?.[0] !== e) return [e];
    const { source, conversation, title, project } = e.origin, dates = messages.map(m => m.date).sort();
    const [from, to] = [dates[0].slice(0, 10), dates[dates.length - 1].slice(0, 10)];
    return [{ kind: 'note', date: dates[0], origin: { source, conversation, message: 'conversation', title, project },
      text: `Imported ${source} conversation "${title}"${project ? ` in ${project}` : ''}, ${from === to ? from : `${from} to ${to}`}, id ${conversation.slice(0, 13)}.`,
      receipt: `import:${digest(JSON.stringify(['conversation', e.receipt]))}` }, e];
  });
}
