import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { record } from './core/cache.ts';
import { ACTIVE_MEMORY, generationPath, memoryDirectory } from './profiles.ts';
import { atomicWrite, publishFile } from './store.ts';

/** Only a profile's active memory and its two settings files cross. All offsets and sizes count bytes. */
export interface MemoryManifest { generation: string; files: Record<string, number | string>; staged?: Record<string, number> }
export interface MemoryPlan { generation: string; files: { name: string; offset: number; size: number; digest?: string }[] }
export interface MemoryDelta { generation: string; files: { name: string; offset: number; data: Uint8Array }[] }
const CHUNK = 256 * 1024;
const metadata = ['config.json', 'AGENTS.md', 'view.json'];
const log = /^(main|tree)\/[\w.-]+\.jsonl$/;
const image = /^images\/[\da-f]+\.(png|jpg|gif|webp)$/;
export const memoryGeneration = (dir: string) => relative(dir, memoryDirectory(dir)).split(sep).join('/') || '.';
function path(dir: string, root: string, name: string) {
  if (name === 'config.json' || name === 'AGENTS.md') return join(dir, name);
  if (name === 'view.json' || log.test(name) || image.test(name)) return join(root, name);
  throw new Error(`Not a memory file: ${name}`);
}

/** Like FileReader, capture the view before the tree, the tree before the log, and images last. The owner can append meanwhile. */
function* names(root: string, staged?: Record<string, number>) {
  yield* metadata;
  for (const sub of ['tree', 'main', 'images']) {
    const dir = join(root, sub);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort().reverse()) {
      const name = `${sub}/${file}`;
      if (log.test(name) || image.test(name)) yield name;
      else if (staged && name.endsWith('.part')) {
        const original = name.slice(0, -5);
        if (log.test(original) || image.test(original)) staged[original] = statSync(join(dir, file)).size;
      }
    }
  }
}

function hash(file: string) {
  const digest = createHash('sha256'), fd = openSync(file, 'r'), buffer = Buffer.allocUnsafe(CHUNK);
  let size = 0;
  try {
    for (let n; (n = readSync(fd, buffer)) > 0; size += n) digest.update(buffer.subarray(0, n));
    return { digest: digest.digest('hex'), size };
  } finally { closeSync(fd); }
}

/** On the replica: include unpublished work for the target generation. Logs only grow; images are content-addressed.
 * Mutable files restart at zero: a second attempt might have different contents even at the same size. */
export function memoryManifest(dir: string, generation = memoryGeneration(dir)): MemoryManifest {
  const root = generationPath(dir, generation), files: MemoryManifest['files'] = {}, staged: Record<string, number> = {};
  for (const name of names(root, staged)) {
    const file = path(dir, root, name), stat = statSync(file, { throwIfNoEntry: false });
    if (stat) files[name] = metadata.includes(name) ? hash(file).digest : stat.size;
  }
  return { generation, files, staged };
}

function read(file: string, offset: number, length: number) {
  const data = Buffer.allocUnsafe(length), fd = openSync(file, 'r');
  try {
    if (readSync(fd, data, 0, length, offset) !== length) throw new Error('Incomplete memory read; retry sync.');
    return data;
  } finally { closeSync(fd); }
}

/** Normally a one-byte probe. A rotated log may end in a complete record without its LF, or a torn write.
 * Search backwards in blocks, parsing only the final candidate record, never the rest of the log. */
function logSize(file: string, size: number) {
  if (!size || read(file, size - 1, 1)[0] === 10) return size;
  let start = size;
  while (start) {
    const offset = Math.max(0, start - CHUNK), newline = read(file, offset, start - offset).lastIndexOf(10);
    start = offset + newline + 1;
    if (newline !== -1) break;
  }
  if (size - start <= CHUNK) {
    const last = read(file, start, size - start);
    try { return record(JSON.parse(last.toString())) ? size : start; } catch { return start; }
  }
  // A single pasted message can itself span many chunks. Detect a cut-off JSON.stringify(record)
  // by its unclosed outer object, without retaining the text (which may itself contain braces).
  let depth = 0, quoted = false, escaped = false;
  for (let offset = start; offset < size; offset += CHUNK) {
    for (const c of read(file, offset, Math.min(CHUNK, size - offset)).toString('latin1')) {
      if (escaped) escaped = false;
      else if (quoted && c === '\\') escaped = true;
      else if (c === '"') quoted = !quoted;
      else if (!quoted && c === '{') depth++;
      else if (!quoted && c === '}' && --depth === 0) return size;
    }
  }
  return start;
}

/** At Home: plan ranges rather than loading missing logs or images. Install dependencies first. */
export function memoryPlan(dir: string, replica: MemoryManifest): MemoryPlan {
  const generation = memoryGeneration(dir), root = generationPath(dir, generation), files: MemoryPlan['files'] = [];
  for (const name of names(root)) {
    const file = path(dir, root, name), have = replica.generation === generation ? replica.files[name] : undefined;
    if (metadata.includes(name)) {
      if (!existsSync(file)) continue;
      const { digest, size } = hash(file);
      if (digest !== have) files.push({ name, offset: 0, size, digest });
      continue;
    }
    const length = statSync(file).size;
    if (length === have) continue;
    const size = log.test(name) ? logSize(file, length) : length;
    if (have === size || !size) continue;
    const prefix = log.test(name) && typeof have === 'number' && have < size ? have : 0;
    const part = replica.generation === generation ? replica.staged?.[name] : undefined;
    const offset = part && part > prefix && part <= size ? part : prefix;
    files.push({ name, offset, size });
  }
  return { generation, files: files.reverse() };
}

/** At Home: read the next (at most 256 KiB) slice within the plan, even if a log has grown meanwhile. */
export function readMemoryChunk(dir: string, generation: string, file: MemoryPlan['files'][number], offset: number): Uint8Array {
  const source = path(dir, generationPath(dir, generation), file.name);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset < file.offset || offset >= file.size || !Number.isSafeInteger(file.size)) throw new Error('Invalid memory range.');
  return read(source, offset, Math.min(file.size - offset, CHUNK));
}

/** On the replica, in order, with one writer. Never append directly to a file a worker may be reading. */
export function stageMemoryChunk(dir: string, generation: string, name: string, offset: number, data: Uint8Array) {
  const file = path(dir, generationPath(dir, generation), name), part = file + '.part';
  if (offset === 0) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  else {
    if (log.test(name) && statSync(file, { throwIfNoEntry: false })?.size === offset) copyFileSync(file, part, constants.COPYFILE_FICLONE);
    if (statSync(part, { throwIfNoEntry: false })?.size !== offset) throw new Error(`Replica changed: ${name}; retry sync.`);
  }
  const fd = openSync(part, offset ? 'a+' : 'w+', 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

/** Check every staged file before publishing any of them. Atomic renames in dependency order keep the current
 * generation readable too. A disconnect or crash at any point can restart from a fresh manifest. */
export function commitMemoryPlan(dir: string, plan: MemoryPlan) {
  const root = generationPath(dir, plan.generation);
  const files = plan.files.map(({ name, size, digest }) => {
    const file = path(dir, root, name), part = file + '.part';
    if (size === 0) stageMemoryChunk(dir, plan.generation, name, 0, Buffer.alloc(0));
    const actual = digest && existsSync(part) ? hash(part) : { digest: undefined, size: statSync(part, { throwIfNoEntry: false })?.size };
    if (actual.size !== size || actual.digest !== digest) throw new Error(`Incomplete or changed ${name}; retry sync.`);
    return file;
  });
  mkdirSync(join(root, 'main'), { recursive: true, mode: 0o700 });
  for (const file of files) publishFile(file + '.part', file);
  atomicWrite(join(dir, ACTIVE_MEMORY), JSON.stringify(plan.generation));
  atomicWrite(join(dir, 'sync.json'), JSON.stringify({ state: 'complete', committed: plan.generation }));
}

interface MemorySyncStatus { state?: string; committed?: string }
export function readMemorySync(dir: string): MemorySyncStatus {
  const file = join(dir, 'sync.json');
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!record(parsed)) return {};
  const state = typeof parsed.state === 'string' ? parsed.state : undefined;
  const committed = typeof parsed.committed === 'string' ? parsed.committed : state === 'complete' ? memoryGeneration(dir) : undefined;
  return { state, committed };
}

/** Record live sync progress or failure without discarding the last committed replica on disk. */
export function markMemorySync(dir: string, state: 'syncing' | 'offline' | 'failed') {
  let committed: string | undefined;
  try { committed = readMemorySync(dir).committed; } catch { /* replace damaged marker */ }
  atomicWrite(join(dir, 'sync.json'), JSON.stringify({ state, committed }));
}

/** One-shot convenience for small copies. */
export function memoryDelta(dir: string, replica: MemoryManifest): MemoryDelta {
  const { generation, files } = memoryPlan(dir, { ...replica, staged: undefined }), root = generationPath(dir, generation);
  return { generation, files: files.map(({ name, offset, size, digest }) => {
    const data = read(path(dir, root, name), offset, size - offset);
    if (digest && createHash('sha256').update(data).digest('hex') !== digest) throw new Error(`Changed ${name}; retry sync.`);
    return { name, offset, data };
  }) };
}
export function applyMemoryDelta(dir: string, { generation, files }: MemoryDelta) {
  for (const { name, offset, data } of files) stageMemoryChunk(dir, generation, name, offset, data);
  commitMemoryPlan(dir, { generation, files: files.map(({ name, offset, data }) => ({ name, offset, size: offset + data.length })) });
}
