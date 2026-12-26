export interface Transport {
  request(req: { url: string; method: 'GET' | 'POST' | 'PUT'; headers?: Record<string, string>; body?: string; timeoutMs?: number }): Promise<{ status: number; json: unknown; text: string }>;
}

export class TransportTimeoutError extends Error {
  constructor() {
    super('request timed out');
    this.name = 'TransportTimeoutError';
  }
}

export function obsidianTransport(requestUrl: typeof import('obsidian').requestUrl): Transport {
  return {
    async request(req) {
      const { timeoutMs: _timeoutMs, ...options } = req;
      const response = await requestUrl({ ...options, throw: false });
      let json: unknown;
      try { json = response.json; } catch { json = undefined; }
      return { status: response.status, json, text: response.text };
    },
  };
}

// Timers are wrapped, not passed as methods: Obsidian's setTimeout throws 'Illegal invocation' when called with another object as this.
export function withTimeout(transport: Transport, ms: number, timers: { set: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>; clear: typeof clearTimeout } = { set: (fn, ms) => setTimeout(fn, ms), clear: t => clearTimeout(t) }): Transport {
  return {
    request(req) {
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => {
        timer = timers.set(() => reject(new TransportTimeoutError()), req.timeoutMs ?? ms);
      });
      return Promise.race([Promise.resolve().then(() => transport.request(req)), timeout]).finally(() => timers.clear(timer!));
    },
  };
}

export function defaultTransport(requestUrl: typeof import('obsidian').requestUrl, ms = 30000): Transport {
  return withTimeout(obsidianTransport(requestUrl), ms);
}
