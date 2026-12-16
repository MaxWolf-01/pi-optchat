import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isEntry, isSummary, type Entry, type Part, type Summary } from './core/memory.ts';
import { EXTENSIONS, type Mime, type Saved, type Store } from './core/store.ts';

const MIMES = new Map<string, Mime>((Object.keys(EXTENSIONS) as Mime[]).map(mime => [EXTENSIONS[mime], mime]));

/** The one place a profile's store is chosen. A `store` setting will plug in here; until then every profile keeps its memory in files. */
export const storeFor = (directory: string, warn: (s: string) => void = console.error): Store => new FileStore(directory, warn);

/** Pi's imports before #201 started each message's text with a "[Historical …]" line; its `[IMP <day>]` head says that now, so
 * loading drops it. Only the two shapes Pi wrote match, `<source> · <ISO time> · conversation <id> · <title>` and (from #64)
 * `<source> · <YYYY-MM-DD HH:MM>Z · <13 characters of the id> · <title>`, so a message that itself starts "[Historical" keeps it.
 * A Claude Code memory note's line names the memory, and its source isn't one word, so it stays. */
export const LEGACY_HEADER = /^\[Historical [a-z]+ · \d{4}-\d{2}-\d{2}(?:T[\d:.]+Z · conversation \S+| \d{2}:\d{2}Z · \S+) · [\s\S]*?\]\n/;

export function localDay(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
export function atomicWrite(file: string, text: string | Uint8Array) {
  mkdirSync(resolve(file, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  // One read-write handle: Windows refuses fsync on a read-only one, and it cannot open a directory at all, so there the file flush is the whole guarantee.
  const fd = openSync(temporary, 'w+', 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  publishFile(temporary, file);
}
/** Flush a directory's rename entries on POSIX; Windows cannot open a directory for fsync. */
export function syncDirectory(directory: string) {
  if (process.platform === 'win32') return;
  const parent = openSync(directory, 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}
/** Atomically publish a flushed temporary file beside its destination. */
export function publishFile(temporary: string, file: string) {
  replaceFile(temporary, file);
  syncDirectory(resolve(file, '..'));
}
/** Windows refuses to replace a file while another process briefly has it open (a virus scan of a file just written, the app reading
 * it) with EPERM, EACCES or EBUSY. That passes within milliseconds, so the rename is retried for about a second, as graceful-fs does. */
export function replaceFile(from: string, to: string) {
  for (let wait = 10; ; wait *= 2) {
    try { return renameSync(from, to); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || wait > 640 || !(code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}
const otherWriter = (file: string) => new Error(`Another process wrote ${file}. Close every other Pi on this profile and restart Pi; nothing was written.`);
/** With `size`, refuses to append unless the file still has that size. A last line left without its newline is ended first. A write
 * cut short is truncated away before the error is thrown. Returns the new size. */
export function appendJson(file: string, value: unknown, size?: number) {
  const fd = openSync(file, 'a+', 0o600);
  try {
    const length = fstatSync(fd).size, last = Buffer.alloc(1);
    if (size !== undefined && length !== size) throw otherWriter(file);
    const torn = length > 0 && readSync(fd, last, 0, 1, length - 1) === 1 && last[0] !== 0x0a;
    const data = Buffer.from((torn ? '\n' : '') + JSON.stringify(value) + '\n');
    // A cut-short write is undone, so the file keeps the size the caller checks against. Windows refuses to truncate through an
    // append handle, so this goes by path; if the undo fails too, the write's own error is still the one thrown.
    try { if (writeSync(fd, data) !== data.length) throw new Error(`Incomplete write: ${file}`); }
    catch (error) { try { truncateSync(file, length); } catch {} throw error; }
    fsyncSync(fd);
    return fstatSync(fd).size;
  } finally { closeSync(fd); }
}
const logs = (dir: string) => existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort() : [];
function readRecordsFrom(file: string, offset: number, size: number, warn: (s: string) => void): { items: unknown[]; nextOffset: number; readSize: number } {
  const length = size - offset;
  if (length <= 0) return { items: [], nextOffset: offset, readSize: size };
  let slice: Buffer;
  if (offset === 0) {
    slice = readFileSync(file);
  } else {
    const buf = Buffer.allocUnsafe(length), fd = openSync(file, 'r');
    let got = 0;
    try {
      while (got < length) {
        const n = readSync(fd, buf, got, length - got, offset + got);
        if (n <= 0) break;
        got += n;
      }
    } finally { closeSync(fd); }
    slice = got === length ? buf : buf.subarray(0, got);
  }
  const items: unknown[] = [];
  let pos = 0, nextOffset = offset;
  while (pos < slice.length) {
    const nl = slice.indexOf(10, pos);
    const end = nl === -1 ? slice.length : nl;
    const line = slice.toString('utf8', pos, end);
    if (!line.trim()) {
      if (nl !== -1) nextOffset = offset + nl + 1;
    } else {
      try {
        items.push(JSON.parse(line));
        nextOffset = offset + (nl === -1 ? slice.length : nl + 1);
      } catch {
        // Complete line terminated by \n that is damaged: skip past it, matching records().
        // Unterminated trailing line: leave nextOffset before it so an in-progress write is retried on next tail.
        if (nl !== -1) {
          warn(`Skipped damaged JSON at ${file}`);
          nextOffset = offset + nl + 1;
        }
      }
    }
    pos = nl === -1 ? slice.length : nl + 1;
  }
  return { items, nextOffset, readSize: offset + slice.length };
}
function records(dir: string, warn: (s: string) => void): unknown[] {
  const result: unknown[] = [];
  for (const name of logs(dir)) {
    const file = join(dir, name);
    for (const [index, line] of readFileSync(file, 'utf8').split('\n').entries()) {
      if (!line.trim()) continue;
      try { result.push(JSON.parse(line)); }
      catch { warn(`Skipped damaged JSON at ${file}:${index + 1}`); }
    }
  }
  return result;
}
function lastLineEntryIndex(file: string, size: number): number | undefined {
  for (const cap of [4096, 65_536]) {
    const length = Math.min(size, cap), offset = size - length;
    const buf = Buffer.allocUnsafe(length), fd = openSync(file, 'r');
    let got = 0;
    try {
      while (got < length) {
        const n = readSync(fd, buf, got, length - got, offset + got);
        if (n <= 0) break;
        got += n;
      }
    } finally { closeSync(fd); }
    const slice = buf.subarray(0, got);
    let end = slice.length;
    while (end > 0 && (slice[end - 1] === 10 || slice[end - 1] === 13 || slice[end - 1] === 32 || slice[end - 1] === 9)) end--;
    if (end === 0) {
      if (offset === 0) return -1;
      continue;
    }
    const prevNl = slice.lastIndexOf(10, end - 1);
    if (prevNl === -1 && offset > 0) continue;
    try {
      const parsed: unknown = JSON.parse(slice.toString('utf8', prevNl + 1, end));
      return isEntry(parsed) ? parsed.i : undefined;
    } catch { return undefined; }
  }
  return undefined;
}
/** Cheaply inspect the tail record of every non-empty log file in `main/` to learn the message count without reading
 * full logs. Checks every file so backwards dates or timezone changes never hide newer entries behind an older name. */
export function logTailCount(directory: string): number | undefined {
  const main = join(directory, 'main');
  const files = logs(main);
  if (!files.length) return 0;
  let maxIndex = -1;
  for (const name of files) {
    const file = join(main, name);
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat || stat.size === 0) continue;
    const last = lastLineEntryIndex(file, stat.size);
    if (last === undefined) return undefined;
    if (last > maxIndex) maxIndex = last;
  }
  return maxIndex + 1;
}

/** Memory as files in one directory: `main/` and `tree/` hold dated JSONL, each line fsynced as it is appended; `view.json` and
 * `images/<hash>.<ext>` are replaced atomically. Every write is done when it returns. */
export class FileStore implements Store {
  /** Each log file's size as this store last left it, so a write by another process is refused instead of interleaved. */
  private readonly lastSeenBytes = new Map<string, number>();
  /** Texts stay in RAM, as before lazy text: Pi has the room, and reads stay as fast. */
  protected readonly texts: string[] = [];
  protected readonly summaries = new Map<string, string>();
  constructor(readonly directory: string, protected readonly warn: (s: string) => void = console.error) {}
  load(): Saved {
    for (const sub of ['main', 'tree']) mkdirSync(join(this.directory, sub), { recursive: true, mode: 0o700 });
    return this.read();
  }
  /** Loads without creating anything. Another process may be writing meanwhile (FileReader): the view refers only to nodes and
   * messages written before it, and a node only to messages, so reading them in that order never meets a part not read yet; a
   * line still being written fails to parse and is skipped. */
  protected read(): Saved {
    const view = join(this.directory, 'view.json');
    // An unreadable view is rebuilt, as a damaged one is.
    let saved: string | undefined;
    if (existsSync(view)) try { saved = readFileSync(view, 'utf8'); } catch { saved = ''; }
    const tree = records(join(this.directory, 'tree'), this.warn);
    const main = join(this.directory, 'main'), entries = records(main, this.warn);
    for (const name of logs(main)) this.lastSeenBytes.set(join(main, name), statSync(join(main, name)).size);
    // Memory checks the rest; a record without its text is as broken here as before.
    if (!entries.every(isEntry)) throw new Error('Invalid/noncontiguous OptChat log; refusing to change it.');
    if (!tree.every(isSummary)) throw new Error('Invalid OptChat summary record.');
    for (const { i, text, origin } of entries) this.texts[i] = origin ? text.replace(LEGACY_HEADER, '') : text;
    for (const { l, i, text } of tree) this.summaries.set(`${l}:${i}`, text);
    return { entries, tree, view: saved };
  }
  text(i: number) { return this.texts[i]; }
  summary({ l, i }: Part) { return this.summaries.get(`${l}:${i}`)!; }
  append(entry: Entry): undefined {
    const file = join(this.directory, 'main', `${localDay()}.jsonl`);
    if (!this.lastSeenBytes.has(file)) this.checkLog(file);
    this.lastSeenBytes.set(file, appendJson(file, entry, this.lastSeenBytes.get(file) ?? 0));
    this.texts[entry.i] = entry.text;
  }
  private checkLog(next: string) {
    const main = dirname(next), names = logs(main);
    if (names.length !== this.lastSeenBytes.size || names.some(n => statSync(join(main, n)).size !== this.lastSeenBytes.get(join(main, n)))) throw otherWriter(next);
  }
  appendNode(node: Summary): undefined { appendJson(join(this.directory, 'tree', `${localDay()}.jsonl`), node); this.summaries.set(`${node.l}:${node.i}`, node.text); }
  saveView(view: string): undefined { atomicWrite(join(this.directory, 'view.json'), view); }
  putImage(name: string, mimeType: Mime, data: Uint8Array): undefined { atomicWrite(join(this.directory, 'images', `${name}.${EXTENSIONS[mimeType]}`), data); }
  image(name: string) {
    let file: string | undefined;
    try { file = readdirSync(join(this.directory, 'images')).find(f => f.startsWith(`${name}.`) && MIMES.has(f.slice(name.length + 1))); } catch { return undefined; }
    const mimeType = file && MIMES.get(file.slice(name.length + 1));
    return file && mimeType ? { mimeType, data: readFileSync(join(this.directory, 'images', file)) } : undefined;
  }
}
type FileCursor = { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: number; offset: number };
type ViewCursor = { ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: number; text?: string };
export type FileDelta = { entries: Entry[]; tree: Summary[]; view?: string; viewChanged: boolean; commit: () => void };

/** A FileStore's directory as it is, for a process that must not change it: loading creates nothing, and every write is dropped. */
export class FileReader extends FileStore {
  private readonly cursors = { main: new Map<string, FileCursor>(), tree: new Map<string, FileCursor>() };
  private viewCursor?: ViewCursor;
  override load(): Saved {
    this.cursors.main.clear();
    this.cursors.tree.clear();
    const viewPath = join(this.directory, 'view.json');
    const viewStat = statSync(viewPath, { bigint: true, throwIfNoEntry: false });
    let saved: string | undefined;
    if (viewStat) {
      try { saved = readFileSync(viewPath, 'utf8'); } catch { saved = ''; }
      this.viewCursor = { ino: viewStat.ino, mtimeNs: viewStat.mtimeNs, ctimeNs: viewStat.ctimeNs, size: Number(viewStat.size), text: saved };
    } else {
      this.viewCursor = undefined;
    }
    const tree = this.scanInitial('tree');
    const entries = this.scanInitial('main');
    if (!entries.every(isEntry)) throw new Error('Invalid/noncontiguous OptChat log; refusing to change it.');
    if (!tree.every(isSummary)) throw new Error('Invalid OptChat summary record.');
    for (const { i, text, origin } of entries) this.texts[i] = origin ? text.replace(LEGACY_HEADER, '') : text;
    for (const { l, i, text } of tree) this.summaries.set(`${l}:${i}`, text);
    return { entries, tree, view: saved };
  }
  private scanInitial(sub: 'main' | 'tree'): unknown[] {
    const dir = join(this.directory, sub), result: unknown[] = [];
    for (const name of logs(dir)) {
      const file = join(dir, name), stat = statSync(file, { bigint: true });
      const { items, nextOffset, readSize } = readRecordsFrom(file, 0, Number(stat.size), this.warn);
      this.cursors[sub].set(name, { ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: readSize, offset: nextOffset });
      for (const item of items) result.push(item);
    }
    return result;
  }
  /** Read only newly appended bytes from `tree/` and `main/`. Returns `'unchanged'` when no file changed,
   * `'reload'` if any tracked file vanished, shrank, changed inode, or was overwritten in place. */
  tail(): FileDelta | 'unchanged' | 'reload' {
    const viewPath = join(this.directory, 'view.json');
    const viewStat = statSync(viewPath, { bigint: true, throwIfNoEntry: false });
    let nextViewCursor = this.viewCursor, viewChanged = false;
    if (!viewStat && this.viewCursor) {
      viewChanged = true; nextViewCursor = undefined;
    } else if (viewStat && (!this.viewCursor || viewStat.ino !== this.viewCursor.ino || viewStat.mtimeNs !== this.viewCursor.mtimeNs || viewStat.ctimeNs !== this.viewCursor.ctimeNs || Number(viewStat.size) !== this.viewCursor.size)) {
      viewChanged = true;
      let text: string;
      try { text = readFileSync(viewPath, 'utf8'); } catch { text = ''; }
      nextViewCursor = { ino: viewStat.ino, mtimeNs: viewStat.mtimeNs, ctimeNs: viewStat.ctimeNs, size: Number(viewStat.size), text };
    }
    const treeUpdates = this.scanTail('tree');
    if (treeUpdates === 'reload') return 'reload';
    const mainUpdates = this.scanTail('main');
    if (mainUpdates === 'reload') return 'reload';
    if (!viewChanged && treeUpdates.next.size === 0 && mainUpdates.next.size === 0) return 'unchanged';
    if (!mainUpdates.items.every(isEntry)) throw new Error('Invalid/noncontiguous OptChat log; refusing to change it.');
    if (!treeUpdates.items.every(isSummary)) throw new Error('Invalid OptChat summary record.');
    const entries = mainUpdates.items, tree = treeUpdates.items;
    return {
      entries, tree, view: nextViewCursor?.text, viewChanged,
      commit: () => {
        this.viewCursor = nextViewCursor;
        for (const [name, cursor] of treeUpdates.next) this.cursors.tree.set(name, cursor);
        for (const [name, cursor] of mainUpdates.next) this.cursors.main.set(name, cursor);
        for (const { i, text, origin } of entries) this.texts[i] = origin ? text.replace(LEGACY_HEADER, '') : text;
        for (const { l, i, text } of tree) this.summaries.set(`${l}:${i}`, text);
      },
    };
  }
  private scanTail(sub: 'main' | 'tree'): { items: unknown[]; next: Map<string, FileCursor> } | 'reload' {
    const dir = join(this.directory, sub), tracked = this.cursors[sub];
    const current = new Set(logs(dir));
    for (const name of tracked.keys()) if (!current.has(name)) return 'reload';
    const items: unknown[] = [], next = new Map<string, FileCursor>();
    for (const name of current) {
      const file = join(dir, name), stat = statSync(file, { bigint: true }), size = Number(stat.size), prev = tracked.get(name);
      if (prev) {
        if (stat.ino !== prev.ino || size < prev.size) return 'reload';
        if (size === prev.size && prev.offset === prev.size) {
          if (stat.mtimeNs !== prev.mtimeNs || stat.ctimeNs !== prev.ctimeNs) return 'reload';
          continue;
        }
        const { items: added, nextOffset, readSize } = readRecordsFrom(file, prev.offset, size, this.warn);
        next.set(name, { ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: readSize, offset: nextOffset });
        for (const item of added) items.push(item);
      } else {
        const { items: added, nextOffset, readSize } = readRecordsFrom(file, 0, size, this.warn);
        next.set(name, { ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: readSize, offset: nextOffset });
        for (const item of added) items.push(item);
      }
    }
    return { items, next };
  }
  override append(): undefined {}
  override appendNode(): undefined {}
  override saveView(): undefined {}
  override putImage(): undefined {}
}
/** The image kept under `name` in the memory in `directory`, read without opening the memory. */
export const readImage = (directory: string, name: string) => new FileReader(directory, () => {}).image(name);
/** Changes whenever the memory in `directory` does: its logs only grow and its view is replaced. Images are left out: each is
 * kept before the message that names it, under a name taken from its bytes, and never replaced, so a new one comes with a new message. */
export function fingerprint(directory: string) {
  const sizes = ['main', 'tree'].flatMap(sub => logs(join(directory, sub)).map(name => `${sub}/${name}:${statSync(join(directory, sub, name)).size}`));
  const view = statSync(join(directory, 'view.json'), { throwIfNoEntry: false });
  return [...sizes, `view:${view?.ino}:${view?.mtimeMs}`].join('|');
}
