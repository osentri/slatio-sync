import { CouchError } from './couch.js';

export type WaitResult = { seq: string | number; changed: boolean };
export type WakeOutcome = 'ok' | 'failed' | 'stop';

const MIN_GAP_MS = 1000;
const MAX_BACKOFF_MS = 60_000;

/**
 * Long-poll loop: wait for a change, then wake() runs a pull. A request cannot be aborted, so stop() and a later start()
 * bump the generation and any older wait result is ignored when it arrives.
 */
export function createChangePoller(deps: {
  wait: (since?: string | number) => Promise<WaitResult>;
  wake: () => Promise<WakeOutcome>;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  let running = false;
  let generation = 0;
  let cursor: string | number | undefined;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resume: (() => void) | undefined;

  const pause = (ms: number) => new Promise<void>(done => {
    resume = done;
    timer = setTimeout(() => { timer = undefined; resume = undefined; done(); }, ms);
  });

  const loop = async (mine: number): Promise<void> => {
    while (mine === generation) {
      const started = now();
      let failed = false;
      try {
        const result = await deps.wait(cursor);
        if (mine !== generation) return;
        const outcome = result.changed ? await deps.wake().catch((): WakeOutcome => 'failed') : 'ok';
        if (mine !== generation) return;
        if (outcome === 'stop') { running = false; return; }
        // Back at once with the seq we asked from: a broken proxy or server, not a quiet poll. Backs off instead of looping.
        const stale = cursor !== undefined && result.seq === cursor && now() - started < MIN_GAP_MS;
        failed = outcome === 'failed' || stale;
        if (!failed) cursor = result.seq;
      } catch (error) {
        if (mine !== generation) return;
        // A revoked or forbidden device: the normal pull raises the access alarm and may stop the loop.
        if (error instanceof CouchError && (error.kind === 'auth' || error.kind === 'forbidden')) {
          const outcome = await deps.wake().catch((): WakeOutcome => 'failed');
          if (mine !== generation) return;
          if (outcome === 'stop') { running = false; return; }
        }
        failed = true;
      }
      failures = failed ? failures + 1 : 0;
      await pause(failed ? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (failures - 1)) : Math.max(0, MIN_GAP_MS - (now() - started)));
    }
  };

  return {
    start(): void {
      if (running) return;
      running = true;
      cursor = undefined;
      failures = 0;
      void loop(++generation);
    },
    stop(): void {
      generation++;
      running = false;
      clearTimeout(timer);
      timer = undefined;
      resume?.();
      resume = undefined;
    },
  };
}
