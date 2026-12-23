import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './protocol.ts';

export function checkWorkspace(dir: string) {
  if (existsSync(join(dir, 'config.json'))) throw new Error('A worker needs its own workspace, not a profile.');
}

/** The worker replaces this file atomically on handshake and before each spawn or tell. */
export function readContext(dir: string): Context | undefined {
  const file = join(dir, 'context.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}
