import type { Logger } from './log.js';
import type { Transport } from './transport.js';

export function loggingTransport(inner: Transport, log: Logger, stage?: (path: string) => string | undefined): Transport {
  return { async request(req) {
    let path = '/';
    try { path = new URL(req.url).pathname; } catch { path = req.url.split(/[?#]/, 1)[0] || '/'; }
    const span = log.span('http.request', { method: req.method, path, ...(stage?.(path) ? { stage: stage(path) } : {}) });
    const start = Date.now();
    let response;
    try {
      response = await inner.request(req);
    } catch (error) {
      // Logging must never replace or mask the transport's own error.
      try { span.fail(error, { ms: Date.now() - start }); } catch { /* ignore: keep the original error */ }
      throw error;
    }
    try {
      span.end({ status: response.status, bytes: response.text.length, ms: Date.now() - start, ok: response.status >= 200 && response.status < 400 });
    } catch { /* ignore: a logging failure must not fail a good response */ }
    return response;
  } };
}
