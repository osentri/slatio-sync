import { b32 } from '../../packages/sync-format/src/encoding.js';

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededBytes(seed: number, length: number): Uint8Array {
  const rng = mulberry32(seed);
  return Uint8Array.from({ length }, () => Math.floor(rng() * 256));
}

export function seededFid(seed: number): () => string {
  const rng = mulberry32(seed);
  return () => b32(Uint8Array.from({ length: 16 }, () => Math.floor(rng() * 256)));
}

export const instantTimers: { set: typeof setTimeout; clear: typeof clearTimeout } = {
  set: ((handler: TimerHandler, _timeout?: number, ...args: unknown[]) => {
    if (typeof handler === 'function') queueMicrotask(() => handler(...args));
    return 0;
  }) as typeof setTimeout,
  clear: (() => undefined) as typeof clearTimeout,
};
