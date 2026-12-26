export type NetSelfTestRequest = { url: string; method: string; headers?: Record<string, string>; body?: string; throw: false };

export async function runNetSelfTest(input: {
  requestUrl: (request: NetSelfTestRequest) => Promise<{ status: number; text?: string; json?: unknown }>;
  fetchFn?: (url: string, init: { method: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; text(): Promise<string> }>;
  baseUrl: string;
  now: () => number;
  platform?: string;
}): Promise<string[]> {
  const lines = [`Date: ${new Date(input.now()).toISOString()}`, `navigator.onLine: ${String(typeof navigator !== 'undefined' ? navigator.onLine : 'unavailable')}`, `platform: ${input.platform ?? 'unknown'}`];
  const targets = [
    { url: `${input.baseUrl}/sync/pair/claim`, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    { url: `${input.baseUrl}/`, method: 'GET' },
  ];
  const attempt = async (label: string, url: string, run: () => Promise<{ status: number; text: string }>) => {
    const start = input.now();
    try {
      const response = await run();
      lines.push(`${label} ${url}: ${input.now() - start}ms status ${response.status} text ${JSON.stringify(response.text.slice(0, 80))}`);
    } catch (error) {
      const e = error as Error;
      const own = Object.fromEntries(['status', 'code', 'errno'].filter(key => Object.hasOwn(error ?? {}, key)).map(key => [key, (error as Record<string, unknown>)[key]]));
      lines.push(`${label} ${url}: ${input.now() - start}ms exception name=${String(e?.name ?? 'Error')} message=${String(e?.message ?? error)} stack=${JSON.stringify(String(e?.stack ?? '').split('\n').slice(0, 3))} own=${JSON.stringify(own)}`);
    }
  };
  for (const target of targets) {
    const options = { method: target.method, ...(target.headers ? { headers: target.headers } : {}), ...(target.body === undefined ? {} : { body: target.body }) };
    await attempt('requestUrl', target.url, async () => {
      const response = await input.requestUrl({ url: target.url, ...options, throw: false });
      return { status: response.status, text: response.text ?? (response.json === undefined ? '' : JSON.stringify(response.json)) };
    });
    if (input.fetchFn) await attempt('fetch', target.url, async () => {
      const response = await input.fetchFn!(target.url, options);
      return { status: response.status, text: await response.text() };
    });
  }
  return lines;
}
