import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { record } from './core/cache.ts';
import { ACTIVE_MEMORY, generationPath, memoryDirectory } from './profiles.ts';
import { atomicWrite, replaceFile, syncDirectory } from './store.ts';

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

const DELTA = /^(.+\.jsonl)\.(\d+)\.delta$/;
const STAGED_FILE = 'staged.json';
type StageRecord = { ino: number; size: number; digest?: string };
/** Staged `.part` / `.<base>.delta` files written by this process without per-chunk fsyncs.
 * Across a process restart or crash, only files durably flushed into `staged.json` are trusted. */
const liveStaged = new Map<string, { ino: number; size: number }>();

function readStageCheckpoint(dir: string): Record<string, StageRecord> {
  const file = join(dir, STAGED_FILE);
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!record(parsed)) return {};
    const out: Record<string, StageRecord> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (record(v) && typeof v.ino === 'number' && typeof v.size === 'number' && (v.digest === undefined || typeof v.digest === 'string')) {
        out[k] = { ino: v.ino, size: v.size, digest: v.digest };
      }
    }
    return out;
  } catch { return {}; }
}

function stageKey(dir: string, stagePath: string) {
  return relative(resolve(dir), resolve(stagePath)).split(sep).join('/');
}

function recordLiveStage(stagePath: string) {
  const stat = statSync(stagePath);
  liveStaged.set(resolve(stagePath), { ino: stat.ino, size: stat.size });
}

function clearLiveStage(stagePath: string) {
  liveStaged.delete(resolve(stagePath));
}

function isVerifiedStage(dir: string, stagePath: string, checkpoint?: Record<string, StageRecord>): number | undefined {
  const stat = statSync(stagePath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return undefined;
  const full = resolve(stagePath);
  const live = liveStaged.get(full);
  if (live && live.ino === stat.ino && live.size === stat.size) return stat.size;
  const saved = (checkpoint ?? readStageCheckpoint(dir))[stageKey(dir, stagePath)];
  if (saved && saved.ino === stat.ino && saved.size === stat.size && saved.digest && hash(stagePath).digest === saved.digest) {
    liveStaged.set(full, { ino: stat.ino, size: stat.size });
    return stat.size;
  }
  return undefined;
}

function flushStagedCheckpoint(dir: string) {
  const prefix = resolve(dir) + sep;
  const checkpoint: Record<string, StageRecord> = {};
  for (const [full, live] of [...liveStaged.entries()]) {
    if (!full.startsWith(prefix)) continue;
    const stat = statSync(full, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.ino !== live.ino || stat.size !== live.size) {
      liveStaged.delete(full);
      continue;
    }
    fsyncFile(full);
    checkpoint[stageKey(dir, full)] = { ino: stat.ino, size: stat.size, digest: hash(full).digest };
  }
  const file = join(dir, STAGED_FILE);
  if (Object.keys(checkpoint).length) atomicWrite(file, JSON.stringify(checkpoint));
  else rmSync(file, { force: true });
}

function pruneStageCheckpoint(dir: string) {
  const file = join(dir, STAGED_FILE);
  if (!existsSync(file)) return;
  const checkpoint = readStageCheckpoint(dir);
  let changed = false;
  for (const key of Object.keys(checkpoint)) {
    if (!existsSync(join(dir, key))) { delete checkpoint[key]; changed = true; }
  }
  if (!Object.keys(checkpoint).length) rmSync(file, { force: true });
  else if (changed) atomicWrite(file, JSON.stringify(checkpoint));
}

/** Like FileReader, capture the view before the tree, the tree before the log, and images last. The owner can append meanwhile. */
function* names(root: string, staged?: Record<string, number>, replicaDir?: string, checkpoint?: Record<string, StageRecord>) {
  yield* metadata;
  for (const sub of ['tree', 'main', 'images']) {
    const dir = join(root, sub);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort().reverse()) {
      const name = `${sub}/${file}`;
      if (log.test(name) || image.test(name)) yield name;
      else if (staged && replicaDir && name.endsWith('.part')) {
        const original = name.slice(0, -5);
        if (log.test(original) || image.test(original)) {
          const full = join(dir, file);
          const verified = isVerifiedStage(replicaDir, full, checkpoint);
          if (verified !== undefined) staged[original] = verified;
          else if (statSync(full, { throwIfNoEntry: false })?.isFile()) rmSync(full, { force: true });
        }
      } else if (staged && replicaDir) {
        const match = DELTA.exec(file);
        if (match) {
          const original = `${sub}/${match[1]}`, expectedBase = Number(match[2]), full = join(dir, file);
          if (log.test(original) && staged[original] === undefined && statSync(join(dir, match[1]), { throwIfNoEntry: false })?.size === expectedBase) {
            const verified = isVerifiedStage(replicaDir, full, checkpoint);
            if (verified !== undefined) staged[original] = expectedBase + verified;
            else if (statSync(full, { throwIfNoEntry: false })?.isFile()) rmSync(full, { force: true });
          } else if (statSync(full, { throwIfNoEntry: false })?.isFile()) {
            rmSync(full, { force: true });
          }
        }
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
  const checkpoint = readStageCheckpoint(dir);
  for (const name of names(root, staged, dir, checkpoint)) {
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

const deltaPath = (file: string, base: number) => `${file}.${base}.delta`;

/** On the replica, in order, with one writer. Full files stage in `.part`; incremental log appends stage only
 * their tail bytes in `.<base>.delta` so Linux ext4 never copies a multi-MB daily log on every message, and a crash
 * after commit before cleanup can never apply a stale delta to a grown file. Flushed once per file at commit. */
export function stageMemoryChunk(dir: string, generation: string, name: string, offset: number, data: Uint8Array) {
  const file = path(dir, generationPath(dir, generation), name), part = file + '.part';
  if (offset === 0) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const existing = statSync(file, { throwIfNoEntry: false })?.size;
    if (existing !== undefined) {
      const stale = deltaPath(file, existing);
      rmSync(stale, { force: true }); clearLiveStage(stale);
    }
    const fd = openSync(part, 'w+', 0o600);
    try { writeFileSync(fd, data); } finally { closeSync(fd); }
    recordLiveStage(part);
    return;
  }
  if (isVerifiedStage(dir, part) === offset) {
    const fd = openSync(part, 'a+', 0o600);
    try { writeFileSync(fd, data); } finally { closeSync(fd); }
    recordLiveStage(part);
    return;
  }
  if (log.test(name)) {
    const base = statSync(file, { throwIfNoEntry: false })?.size;
    if (base !== undefined && offset >= base) {
      const tail = offset - base, delta = deltaPath(file, base);
      if (tail === 0 || isVerifiedStage(dir, delta) === tail) {
        if (tail === 0) { rmSync(part, { force: true }); clearLiveStage(part); }
        const fd = openSync(delta, tail ? 'a+' : 'w+', 0o600);
        try { writeFileSync(fd, data); } finally { closeSync(fd); }
        recordLiveStage(delta);
        return;
      }
    }
  }
  throw new Error(`Replica changed: ${name}; retry sync.`);
}

function fsyncFile(file: string) {
  const fd = openSync(file, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function appendDelta(file: string, delta: string, base: number, deltaSize: number) {
  const src = openSync(delta, 'r');
  let dst: number | undefined;
  try {
    dst = openSync(file, 'r+');
    if (fstatSync(dst).size !== base) throw new Error(`Replica changed: ${file}; retry sync.`);
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(1, deltaSize)));
    let copied = 0, wrote = false;
    try {
      while (copied < deltaSize) {
        const want = Math.min(buffer.length, deltaSize - copied);
        const n = readSync(src, buffer, 0, want, copied);
        if (n <= 0) throw new Error(`Incomplete delta for ${file}; retry sync.`);
        let written = 0;
        while (written < n) {
          const step = writeSync(dst, buffer, written, n - written, base + copied + written);
          if (step > 0) wrote = true;
          written += step;
        }
        copied += n;
      }
      fsyncSync(dst);
    } catch (error) {
      if (wrote) try { ftruncateSync(dst, base); } catch {}
      throw error;
    }
  } finally {
    if (dst !== undefined) closeSync(dst);
    closeSync(src);
  }
  rmSync(delta, { force: true });
  clearLiveStage(delta);
}

type CommitOp =
  | { kind: 'replace'; file: string; part: string }
  | { kind: 'append'; file: string; delta: string; base: number; deltaSize: number };

/** Check every staged file before publishing any of them. Atomic renames and verified log appends in dependency order
 * keep the current generation readable too. A disconnect or crash at any point can restart from a fresh manifest. */
export function commitMemoryPlan(dir: string, plan: MemoryPlan) {
  const root = generationPath(dir, plan.generation), checkpoint = readStageCheckpoint(dir);
  const ops: CommitOp[] = plan.files.map(({ name, size, digest }) => {
    const file = path(dir, root, name), part = file + '.part';
    if (size === 0) stageMemoryChunk(dir, plan.generation, name, 0, Buffer.alloc(0));
    if (existsSync(part)) {
      const verified = isVerifiedStage(dir, part, checkpoint);
      const actualDigest = digest && verified === size ? hash(part).digest : undefined;
      if (verified !== size || actualDigest !== digest) throw new Error(`Incomplete or changed ${name}; retry sync.`);
      return { kind: 'replace', file, part };
    }
    if (log.test(name) && !digest && existsSync(file)) {
      const base = statSync(file).size, delta = deltaPath(file, base);
      const deltaSize = isVerifiedStage(dir, delta, checkpoint);
      if (deltaSize !== undefined && base + deltaSize === size) return { kind: 'append', file, delta, base, deltaSize };
    }
    throw new Error(`Incomplete or changed ${name}; retry sync.`);
  });
  mkdirSync(join(root, 'main'), { recursive: true, mode: 0o700 });
  for (const op of ops) if (op.kind === 'replace') fsyncFile(op.part);
  let pendingDir: string | undefined;
  for (const op of ops) {
    if (op.kind === 'replace') {
      const parent = dirname(op.file);
      if (pendingDir && pendingDir !== parent) syncDirectory(pendingDir);
      replaceFile(op.part, op.file);
      clearLiveStage(op.part);
      pendingDir = parent;
    } else {
      if (pendingDir) { syncDirectory(pendingDir); pendingDir = undefined; }
      appendDelta(op.file, op.delta, op.base, op.deltaSize);
    }
  }
  if (pendingDir) syncDirectory(pendingDir);
  pruneStageCheckpoint(dir);
  const activeFile = join(dir, ACTIVE_MEMORY), activeValue = JSON.stringify(plan.generation);
  if (!existsSync(activeFile) || readFileSync(activeFile, 'utf8') !== activeValue) atomicWrite(activeFile, activeValue);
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
  if (state === 'offline' || state === 'failed') flushStagedCheckpoint(dir);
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
