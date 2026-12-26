import { describe, expect, it } from 'vitest';
import { world } from '../test-support/devices.js';

// Audit F-11: every push PUT every chunk, and each chunk the server already held answered 409 and was then
// downloaded to compare: a one-line edit of a 5.5 MB note cost about twice the file size in traffic.
describe('pushing a one-line edit of a large note', () => {
  it('sends only the chunks the server does not hold and downloads none', async () => {
    const { slatio, fake, a, b } = await world('f11', { instant: true });
    const lines = Array.from({ length: 80000 }, (_, i) => `line ${i} ${'x'.repeat(50)} ${(i * 2654435761) % 1000003}`).join('\n');
    a.io.setText('big.md', lines);
    expect((await a.runtime.push({ kind: 'upsert', path: 'big.md' })).status).toBe('pushed');
    const edited = lines.replace('line 40000 ', 'line 40000 EDIT ');
    a.io.setText('big.md', edited);
    const start = fake.calls.length;
    expect((await a.runtime.push({ kind: 'upsert', path: 'big.md' })).status).toBe('pushed');
    const calls = fake.calls.slice(start);
    const chunkPuts = calls.filter(call => call.method === 'PUT' && call.path.includes('/c%3A')).length;
    const chunkGets = calls.filter(call => call.method === 'GET' && call.path.includes('/c%3A')).length;
    expect(chunkPuts).toBeGreaterThanOrEqual(1);
    expect(chunkPuts).toBeLessThanOrEqual(2);
    expect(chunkGets).toBe(0);
    await slatio.checkpoint();
    expect((await b.runtime.pull()).status).toBe('ok');
    expect(b.io.text('big.md')).toBe(edited);
  });
});
