import { describe, expect, it, vi } from 'vitest';
import { runNetSelfTest } from '../src/net-selftest.js';

describe('network self-test', () => {
  it('records HTTP responses and request exceptions without failing the run', async () => {
    let clock = 100;
    const requestUrl = vi.fn().mockRejectedValueOnce(Object.assign(new TypeError('net::ERR_NAME_NOT_RESOLVED'), { code: 'EHOST' })).mockResolvedValue({ status: 400, text: 'bad_request response text' });
    const fetchFn = vi.fn().mockResolvedValue({ status: 400, text: async () => 'bad_request from fetch' });
    const lines = await runNetSelfTest({ requestUrl, fetchFn, baseUrl: 'https://slatio.test', now: () => clock++ });
    expect(lines.join('\n')).toContain('status 400');
    expect(lines.join('\n')).toContain('name=TypeError');
    expect(lines.join('\n')).toContain('net::ERR_NAME_NOT_RESOLVED');
    expect(lines.join('\n')).not.toContain('example.com');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(requestUrl).toHaveBeenCalledTimes(2);
  });
});
