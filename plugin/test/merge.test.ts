import { describe, expect, it } from 'vitest';
import { conflictCopyName, mergeJson, mergeText } from '../src/merge.js';
import { guardPath } from '../src/vault-io.js';

describe('mergeText', () => {
  it('handles identity and one-sided edits', () => {
    expect(mergeText('base', 'same', 'same')).toEqual({ status: 'merged', text: 'same' });
    expect(mergeText('base', 'base', 'remote')).toEqual({ status: 'merged', text: 'remote' });
    expect(mergeText('base', 'local', 'base')).toEqual({ status: 'merged', text: 'local' });
  });

  it('merges edits separated in a longer note', () => {
    const base = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n';
    const local = base.replace('line 2\n', 'local edit\n');
    const remote = base.replace('line 17\n', 'remote edit\n');
    const result = mergeText(base, local, remote);
    expect(result.status).toBe('merged');
    if (result.status === 'merged') {
      expect(result.text).toContain('local edit\n');
      expect(result.text).toContain('remote edit\n');
    }
  });

  it('conflicts on overlapping edits and merges adjacent line replacements', () => {
    expect(mergeText('a\nb\nc\n', 'a\nlocal\nc\n', 'a\nremote\nc\n')).toEqual({ status: 'conflict' });
    expect(mergeText('a\nb\nc\nd\n', 'a\nlocal\nlocal-c\nd\n', 'a\nb\nremote\nd\n')).toEqual({ status: 'conflict' });
    expect(mergeText('a\nb\n', 'A\nb\n', 'a\nB\n')).toEqual({ status: 'merged', text: 'A\nB\n' });
  });

  it('keeps an identical inserted line once', () => {
    expect(mergeText('a\nb\n', 'a\nnew\nb\n', 'a\nnew\nb\n')).toEqual({ status: 'merged', text: 'a\nnew\nb\n' });
  });

  it('preserves CRLF and a missing final newline', () => {
    expect(mergeText('a\r\nb\r\nc\r\n', 'A\r\nb\r\nc\r\n', 'a\r\nb\r\nC\r\n')).toEqual({ status: 'merged', text: 'A\r\nb\r\nC\r\n' });
    expect(mergeText('a\nb\nc', 'A\nb\nc', 'a\nb\nC')).toEqual({ status: 'merged', text: 'A\nb\nC' });
  });

  it('handles an empty base and applies the diff size guard', () => {
    expect(mergeText('', '', 'right\n')).toEqual({ status: 'merged', text: 'right\n' });
    const base = Array.from({ length: 2000 }, (_, i) => `b${i}`).join('\n');
    expect(mergeText(base, `${base} local`, `${base} remote`)).toEqual({ status: 'conflict' });
  });

  it('merges 200 seeded pairs of separated edits', () => {
    let seed = 0x51a710;
    const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
    for (let n = 0; n < 200; n++) {
      const baseLines = Array.from({ length: 30 }, (_, i) => `base-${n}-${i}`);
      const leftIndex = 2 + random() % 8;
      let rightIndex = 20 + random() % 8;
      if (rightIndex - leftIndex < 2) rightIndex = leftIndex + 2;
      const leftLine = `insert-left-${n}`;
      const rightLine = `insert-right-${n}`;
      const base = `${baseLines.join('\n')}\n`;
      const localLines = [...baseLines]; localLines[leftIndex] = leftLine;
      const remoteLines = [...baseLines]; remoteLines[rightIndex] = rightLine;
      const result = mergeText(base, `${localLines.join('\n')}\n`, `${remoteLines.join('\n')}\n`);
      expect(result.status, `case ${n}`).toBe('merged');
      if (result.status !== 'merged') continue;
      const output = result.text.split('\n');
      expect(output).toContain(leftLine);
      expect(output).toContain(rightLine);
      let cursor = 0;
      for (let i = 0; i < baseLines.length; i++) {
        if (i === leftIndex || i === rightIndex) continue;
        const found = output.indexOf(baseLines[i]!, cursor);
        expect(found, `case ${n}, unchanged base line ${i}`).toBeGreaterThanOrEqual(cursor);
        cursor = found + 1;
      }
    }
  });
});

describe('mergeJson', () => {
  it('merges different keys and preserves the local trailing newline choice', () => {
    expect(mergeJson('{"a":1,"b":2}', '{"a":3,"b":2}\n', '{"a":1,"b":4}')).toEqual({
      status: 'merged', text: '{\n  "a": 3,\n  "b": 4\n}\n',
    });
  });

  it('deletes a key against an unchanged side and conflicts on different changes', () => {
    expect(mergeJson('{"a":1,"b":2}', '{"a":1}', '{"a":1,"b":2}')).toEqual({ status: 'merged', text: '{\n  "a": 1\n}' });
    expect(mergeJson('{"a":1}', '{"a":2}', '{"a":3}')).toEqual({ status: 'conflict' });
    expect(mergeJson('{"a":1}', '{}', '{"a":2}')).toEqual({ status: 'conflict' });
  });

  it('conflicts on invalid JSON and merges canvas arrays by id', () => {
    expect(mergeJson('{', '{}', '{}')).toEqual({ status: 'conflict' });
    const base = JSON.stringify({ nodes: [{ id: 'a', x: 1 }, { id: 'b', x: 2 }] });
    const local = JSON.stringify({ nodes: [{ id: 'a', x: 3 }, { id: 'b', x: 2 }, { id: 'c', x: 4 }] });
    const remote = JSON.stringify({ nodes: [{ id: 'a', x: 1 }, { id: 'b', x: 5 }, { id: 'd', x: 6 }] });
    expect(mergeJson(base, local, remote)).toEqual({ status: 'merged', text: JSON.stringify({
      nodes: [{ id: 'a', x: 3 }, { id: 'b', x: 5 }, { id: 'c', x: 4 }, { id: 'd', x: 6 }],
    }, null, 2) });
  });

  it('preserves special object keys while merging', () => {
    const result = mergeJson(
      '{"__proto__":"x","constructor":"base","prototype":"base","n":1,"m":1}',
      '{"__proto__":"x","constructor":"local","prototype":"base","n":2,"m":1}',
      '{"__proto__":"x","constructor":"base","prototype":"remote","n":1,"m":2}',
    );
    expect(result.status).toBe('merged');
    if (result.status !== 'merged') return;
    expect(result.text).toContain('"__proto__": "x"');
    const parsed = JSON.parse(result.text);
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    expect([parsed.__proto__, parsed.constructor, parsed.prototype, parsed.n, parsed.m])
      .toEqual(['x', 'local', 'remote', 2, 2]);
  });

  it('conflicts on integers that cannot round-trip and merges ordinary numbers', () => {
    expect(mergeJson('{"id":1,"n":1}', '{"id":12345678901234567890,"n":1}', '{"id":1,"n":2}'))
      .toEqual({ status: 'conflict' });
    expect(mergeJson('{"a":1.5,"b":1000}', '{"a":2.5,"b":1000}', '{"a":1.5,"b":1e3}'))
      .toEqual({ status: 'merged', text: '{\n  "a": 2.5,\n  "b": 1000\n}' });
  });

  it('conflicts on exponent numbers that overflow or underflow', () => {
    expect(mergeJson('{"n":1}', '{"n":1e400}', '{"n":1}')).toEqual({ status: 'conflict' });
    expect(mergeJson('{"n":1}', '{"n":1e-400}', '{"n":1}')).toEqual({ status: 'conflict' });
  });

  it('keeps local canvas order while merging remote edits', () => {
    const base = '{"nodes":[{"id":"a","x":1},{"id":"b","x":2},{"id":"c","x":3}]}';
    const local = '{"nodes":[{"id":"c","x":3},{"id":"a","x":1},{"id":"b","x":2}]}';
    const remote = '{"nodes":[{"id":"a","x":1},{"id":"b","x":9},{"id":"c","x":3}]}';
    const result = mergeJson(base, local, remote);
    expect(result.status).toBe('merged');
    if (result.status !== 'merged') return;
    expect(JSON.parse(result.text)).toEqual({
      nodes: [{ id: 'c', x: 3 }, { id: 'a', x: 1 }, { id: 'b', x: 9 }],
    });
  });
});

describe('conflictCopyName', () => {
  const when = new Date(2026, 10, 21, 9, 7);
  const id = 'cegkxxm2qt4ithtjgq2ygcshfm';
  it('names the copy by device name, then the first 4 characters of the id', () => {
    expect(conflictCopyName('folder/sub/Note.md', { dv: id, x: { dn: 'Desk 2' } }, when)).toBe('folder/sub/Note (conflict, Desk 2 cegk, 2026-11-21 09.07).md');
    expect(conflictCopyName('folder/Note', { dv: id, x: { dn: 'Device' } }, when)).toBe('folder/Note (conflict, Device cegk, 2026-11-21 09.07)');
  });
  it('keeps two devices with the same default name apart by id', () => {
    expect(conflictCopyName('Note.md', { dv: id, x: { dn: 'Mac' } }, when)).toBe('Note (conflict, Mac cegk, 2026-11-21 09.07).md');
    expect(conflictCopyName('Note.md', { dv: 'abcdwfx7k2p3m4n5q6r7s8t9u0', x: { dn: 'Mac' } }, when)).toBe('Note (conflict, Mac abcd, 2026-11-21 09.07).md');
  });
  it('falls back to device and the id when the name is missing or empty', () => {
    expect(conflictCopyName('folder/.hidden', { dv: id, x: { dn: '' } }, when)).toBe('folder/.hidden (conflict, device cegk, 2026-11-21 09.07)');
    expect(conflictCopyName('Note.md', { dv: id }, when)).toBe('Note (conflict, device cegk, 2026-11-21 09.07).md');
    expect(conflictCopyName('Note.md', { x: { dn: '' } }, when)).toBe('Note (conflict, device, 2026-11-21 09.07).md');
  });
  it('removes characters that are not safe in file names and caps the name', () => {
    expect(conflictCopyName('folder/a.b.md', { dv: id, x: { dn: '../../x' } }, when)).toBe('folder/a.b (conflict, ....x cegk, 2026-11-21 09.07).md');
    expect(conflictCopyName('Note.md', { dv: id, x: { dn: 'a:b*c?"<>|#^[]\u0007d.' } }, when)).toBe('Note (conflict, abcd cegk, 2026-11-21 09.07).md');
    expect(conflictCopyName('Note.md', { dv: id, x: { dn: 'x'.repeat(40) } }, when)).toBe(`Note (conflict, ${'x'.repeat(32)} cegk, 2026-11-21 09.07).md`);
    expect(guardPath(conflictCopyName('folder/sub/Note.md', { dv: id, x: { dn: 'Desk 2' } }, when))).toBe('folder/sub/Note (conflict, Desk 2 cegk, 2026-11-21 09.07).md');
  });
});

describe('mergeJson layout', () => {
  const json = (value: object, indent: string | number, eol: string) => JSON.stringify(value, null, indent).replace(/\n/g, eol) + eol;

  it.each([['\t', '\r\n'], [2 as const, '\n']])('keeps the local indent %j and line ending %j', (indent, eol) => {
    const base = { list: [1], note: 'x\ny' };
    const result = mergeJson(json(base, indent, eol), json({ ...base, a: 1 }, indent, eol), json({ ...base, b: 2 }, indent, eol));
    expect(result).toEqual({ status: 'merged', text: json({ ...base, a: 1, b: 2 }, indent, eol) });
  });
});
