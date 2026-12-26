import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Plan test 11: no log line carries the device id, login, database, vault id, ovid or marker.
// Scans single-line log and console calls in src. A call split across lines needs a manual look.
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const LOG_CALL = /\b(log\??|console)\.(log|debug|info|warn|error)\(/;
const IDENTITY = /\b(ovid|vaultId|deviceId|username|dbName|couchUrl|deviceMarkers?|deviceName)\b|Prefix/i;

/** Lines that are log calls naming an identity word. */
export function identityLogLines(lines: readonly string[]): number[] {
  return lines.flatMap((line, index) => (LOG_CALL.test(line) && IDENTITY.test(line) ? [index + 1] : []));
}

describe('log lines (plan test 11)', () => {
  it('scanner flags an identity word in a log or console call and ignores ordinary words', () => {
    expect(identityLogLines(["console.warn('x', deviceId)", "log.info('y', { vaultId })", "plugin.log?.error('z', { ovidPrefix: 1 })"])).toEqual([1, 2, 3]);
    expect(identityLogLines(["log.info('pair', { provided: 1 })", "const deviceIdLength = 3", "console.warn(chooseDeviceId(x))"])).toEqual([]);
  });

  it('no log or console call in src names an identity word', async () => {
    const offenders: string[] = [];
    for (const entry of await readdir(SRC, { withFileTypes: true })) {
      const file = entry.name;
      if (!file.endsWith('.ts')) continue;
      const lines = (await readFile(`${SRC}${file}`, 'utf8')).split('\n');
      for (const line of identityLogLines(lines)) offenders.push(`${file}:${line}`);
    }
    expect(offenders).toEqual([]);
  });
});
