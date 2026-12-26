import { describe, expect, it } from 'vitest';
import { allFileRecords, world, type Device } from '../test-support/devices.js';

// Two notes whose names differ only in letter case: the second is renamed to a "case conflict" name and both sync.

const ASIDE = /^notes\/Plan \(case conflict [^)]+\)\.md$/;

async function start(prefix: string, insensitive = false) {
  const w = await world(prefix);
  w.b.io.caseInsensitive = insensitive;
  w.a.io.setText('notes/plan.md', 'first\n');
  expect(await w.a.runtime.push({ kind: 'upsert', path: 'notes/plan.md' })).toMatchObject({ status: 'pushed' });
  await w.slatio.checkpoint();
  return w;
}
async function sync(device: Device, slatio: { checkpoint(): Promise<unknown> }) {
  await slatio.checkpoint();
  expect((await device.runtime.pull()).status).toBe('ok');
}
const live = async (w: Awaited<ReturnType<typeof start>>) => (await allFileRecords(w.fake, w.slatio)).filter(record => !record.d).map(record => record.p).sort();
const texts = (device: Device) => device.io.list().map(path => device.io.text(path)).sort();

describe('case-only name collision', () => {
  it('renames the second note while running, and both sync', async () => {
    const w = await start('case-run');
    w.a.io.setText('notes/Plan.md', 'second\n');
    const result = await w.a.runtime.push({ kind: 'upsert', path: 'notes/Plan.md' });
    expect(result).toMatchObject({ status: 'pushed', caseRenamed: { from: 'notes/Plan.md', to: expect.stringMatching(ASIDE) } });
    const aside = result.caseRenamed!.to;
    expect(w.a.io.list()).toEqual([aside, 'notes/plan.md']);
    expect(await live(w)).toEqual([aside, 'notes/plan.md']);
    await sync(w.b, w.slatio);
    expect(texts(w.b)).toEqual(['first\n', 'second\n']);
    // The watcher's later events for the vacated name send nothing.
    expect(await w.a.runtime.push({ kind: 'upsert', path: 'notes/Plan.md' })).toMatchObject({ status: 'unchanged' });
    expect(await live(w)).toEqual([aside, 'notes/plan.md']);
  });

  it('renames the second note found by the startup scan', async () => {
    const w = await start('case-scan');
    w.a.io.setText('notes/Plan.md', 'second\n');
    const scan = await w.a.runtime.scanLocal();
    expect(scan.changes).toEqual([{ kind: 'upsert', path: 'notes/Plan.md' }]);
    expect(scan.notices).toEqual([]);
    for (const change of scan.changes) expect(await w.a.runtime.push(change)).toMatchObject({ status: 'pushed' });
    await sync(w.b, w.slatio);
    expect(texts(w.b)).toEqual(['first\n', 'second\n']);
    expect(w.a.io.text('notes/plan.md')).toBe('first\n');
  });

  it('takes a suffixed name when the case conflict name is taken', async () => {
    const w = await start('case-taken');
    w.a.io.setText('notes/Plan.md', 'second\n');
    const first = (await w.a.runtime.push({ kind: 'upsert', path: 'notes/Plan.md' })).caseRenamed!.to;
    w.a.io.setText('notes/PLAN.md', 'third\n');
    w.a.io.setText(first.replace('Plan', 'PLAN'), 'kept\n');
    const next = (await w.a.runtime.push({ kind: 'upsert', path: 'notes/PLAN.md' })).caseRenamed!.to;
    expect(next).toMatch(/^notes\/PLAN \(case conflict [^)]+\) 2\.md$/);
    expect(texts(w.a)).toEqual(['first\n', 'kept\n', 'second\n', 'third\n']);
  });

  it('on a case-insensitive disk, renames the unsent local note before the other device note is written', async () => {
    const w = await start('case-mac', true);
    w.b.io.setText('notes/Plan.md', 'mine\n');
    const pulled = await w.b.runtime.pull();
    expect(pulled).toMatchObject({ status: 'ok', caseRenamed: [{ from: 'notes/Plan.md', to: expect.stringMatching(ASIDE) }], conflicts: [] });
    const aside = pulled.caseRenamed![0]!.to;
    expect(w.b.io.text('notes/plan.md')).toBe('first\n');
    expect(w.b.io.text(aside)).toBe('mine\n');
    expect(w.b.changed).toContain(aside);
    expect(await w.b.runtime.push({ kind: 'upsert', path: aside })).toMatchObject({ status: 'pushed' });
    expect(await w.b.runtime.push({ kind: 'upsert', path: 'notes/Plan.md' })).toMatchObject({ status: 'unchanged' });
    await sync(w.a, w.slatio);
    expect(texts(w.a)).toEqual(['first\n', 'mine\n']);
    expect(await live(w)).toEqual([aside, 'notes/plan.md']);
  });

  it.each([false, true])('a case-only rename of one note stays a rename (caseInsensitive=%s)', async insensitive => {
    const w = await start(`case-one-${insensitive}`);
    w.a.io.caseInsensitive = insensitive;
    await w.a.io.rename('notes/plan.md', 'notes/Plan.md');
    const result = await w.a.runtime.push({ kind: 'rename', from: 'notes/plan.md', to: 'notes/Plan.md' });
    expect(result).toMatchObject({ status: 'pushed' });
    expect(result.caseRenamed).toBeUndefined();
    expect(w.a.io.list()).toEqual(['notes/Plan.md']);
    expect(await live(w)).toEqual(['notes/Plan.md']);
  });

  it('a case-only rename seen only as a changed name stays a rename', async () => {
    const w = await start('case-one-upsert');
    w.a.io.caseInsensitive = true;
    await w.a.io.rename('notes/plan.md', 'notes/Plan.md');
    expect(await w.a.runtime.push({ kind: 'upsert', path: 'notes/Plan.md' })).toMatchObject({ status: 'pushed' });
    expect(w.a.io.list()).toEqual(['notes/Plan.md']);
    expect(await live(w)).toEqual(['notes/Plan.md']);
  });

  it.each([false, true])('the startup scan sends a case-only rename made while closed (edited=%s)', async edited => {
    const w = await start(`case-closed-${edited}`);
    w.a.io.caseInsensitive = true;
    await w.a.io.rename('notes/plan.md', 'notes/Plan.md');
    if (edited) w.a.io.setText('notes/Plan.md', 'edited\n');
    const scan = await w.a.runtime.scanLocal();
    expect(scan.changes).toEqual([{ kind: 'rename', from: 'notes/plan.md', to: 'notes/Plan.md' }]);
    expect(await w.a.runtime.push(scan.changes[0]!)).toMatchObject({ status: 'pushed' });
    expect(await live(w)).toEqual(['notes/Plan.md']);
    await sync(w.b, w.slatio);
    expect(w.b.io.list()).toEqual(['notes/Plan.md']);
    expect(w.b.io.text('notes/Plan.md')).toBe(edited ? 'edited\n' : 'first\n');
  });

  it('an unreadable respelled note does not fail the startup scan', async () => {
    const w = await start('case-unreadable');
    w.a.io.caseInsensitive = true;
    await w.a.io.rename('notes/plan.md', 'notes/Plan.md');
    w.a.io.unreadable.add('notes/Plan.md');
    expect(await w.a.runtime.scanLocal()).toMatchObject({ status: 'ok' });
  });

  it('the startup scan sends no rename for a folder that differs only in case', async () => {
    const w = await start('case-folder');
    w.a.io.caseInsensitive = true;
    await w.a.io.rename('notes/plan.md', 'Notes/plan.md');
    expect((await w.a.runtime.scanLocal()).changes).toEqual([]);
    w.a.io.setText('Notes/plan.md', 'edited\n');
    expect(await w.a.runtime.push({ kind: 'upsert', path: 'Notes/plan.md' })).toMatchObject({ status: 'pushed' });
    expect(await live(w)).toEqual(['notes/plan.md']);
  });
});
