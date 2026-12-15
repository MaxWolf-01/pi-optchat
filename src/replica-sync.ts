import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { record } from './core/cache.ts';
import { ACTIVE_MEMORY, generationPath, memoryDirectory } from './profiles.ts';
import { atomicWrite } from './store.ts';

/** The app transports bytes, not file paths chosen by a caller. Only a profile's active memory and its two settings files cross. */
export interface MemoryManifest { generation: string; files: Record<string, number | string> }
export interface MemoryDelta { generation: string; files: { name: string; offset: number; data: Uint8Array }[] }
const metadata = ['config.json', 'AGENTS.md', 'view.json'];
const log = /^(main|tree)\/[\w.-]+\.jsonl$/;
const image = /^images\/[\da-f]+\.(png|jpg|gif|webp)$/;
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const generation = (dir: string) => relative(dir, memoryDirectory(dir)).split(sep).join('/') || '.';
function path(dir: string, root: string, name: string) {
  if (name === 'config.json' || name === 'AGENTS.md') return join(dir, name);
  if (name === 'view.json' || log.test(name) || image.test(name)) return join(root, name);
  throw new Error(`Not a memory file: ${name}`);
}

/** Like FileReader, capture the view before the tree, the tree before the log, and images last. The owner can append meanwhile. */
function* names(root: string) {
  yield* metadata;
  for (const sub of ['tree', 'main', 'images']) {
    const dir = join(root, sub);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort().reverse()) {
      const name = `${sub}/${file}`;
      if (log.test(name) || image.test(name)) yield name;
    }
  }
}

/** On the replica: logs are append-only, images content-addressed. The three mutable files need content comparisons. */
export function memoryManifest(dir: string): MemoryManifest {
  const active = generation(dir), root = generationPath(dir, active), files: MemoryManifest['files'] = {};
  for (const name of names(root)) {
    const file = path(dir, root, name), stat = statSync(file, { throwIfNoEntry: false });
    if (stat) files[name] = metadata.includes(name) ? hash(readFileSync(file)) : stat.size;
  }
  return { generation: active, files };
}

/** At home: capture just the missing bytes. A different generation or a shorter file starts from zero. */
export function memoryDelta(dir: string, replica: MemoryManifest): MemoryDelta {
  const active = generation(dir), root = generationPath(dir, active), files: MemoryDelta['files'] = [];
  for (const name of names(root)) {
    const file = path(dir, root, name), have = replica.generation === active ? replica.files[name] : undefined;
    if (metadata.includes(name)) {
      if (!existsSync(file)) continue;
      const data = readFileSync(file);
      if (hash(data) !== have) files.push({ name, offset: 0, data });
      continue;
    }
    const size = statSync(file).size;
    if (have === size) continue;
    const offset = log.test(name) && typeof have === 'number' && have < size ? have : 0;
    let data = Buffer.alloc(size - offset);
    const fd = openSync(file, 'r');
    try {
      if (readSync(fd, data, 0, data.length, offset) !== data.length) throw new Error(`Incomplete read of ${name}; retry sync.`);
    } finally { closeSync(fd); }
    // Yesterday's log may never get another append. Keep a complete final record even without its newline;
    // leave a torn one for the next delta, at exactly the same byte offset.
    if (log.test(name) && data.length && data.at(-1) !== 10) {
      const end = data.lastIndexOf(10) + 1;
      let last: unknown;
      try { last = JSON.parse(data.subarray(end).toString()); } catch { /* partial line */ }
      if (!record(last)) data = data.subarray(0, end);
      if (!data.length) continue;
    }
    files.push({ name, offset, data });
  }
  return { generation: active, files: files.reverse() };
}

/** Apply a delta to a dedicated replica, never to a live profile. Publish dependencies first, then the pointer, then readiness.
 * A failed transfer can restart from a new manifest: even log tails land as whole files, never half a JSON line. */
export function applyMemoryDelta(dir: string, delta: MemoryDelta) {
  const root = generationPath(dir, delta.generation);
  mkdirSync(join(root, 'main'), { recursive: true, mode: 0o700 });
  for (const { name, offset, data } of delta.files) {
    const file = path(dir, root, name);
    if (!offset) atomicWrite(file, data);
    else {
      const prefix = readFileSync(file);
      if (!log.test(name) || prefix.length !== offset) throw new Error(`Replica changed: ${name}; retry sync.`);
      atomicWrite(file, Buffer.concat([prefix, data]));
    }
  }
  atomicWrite(join(dir, ACTIVE_MEMORY), JSON.stringify(delta.generation));
  atomicWrite(join(dir, 'sync.json'), JSON.stringify({ state: 'complete' }));
}
