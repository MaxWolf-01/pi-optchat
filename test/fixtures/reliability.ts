import { randomInt } from 'node:crypto';

/** Same short traces in CI; longer, replayable traces for npm run test:fuzz. */
export const soak = process.env.npm_lifecycle_event === 'test:fuzz';
export const seed = Number(process.env.SEED ?? (soak ? randomInt(2 ** 32) : 42));
if (!Number.isSafeInteger(seed)) throw new Error('SEED must be an integer');
export function random() {
  let state = seed;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
  };
}
