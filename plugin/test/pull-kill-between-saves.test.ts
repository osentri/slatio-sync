import { describe, expect, it } from 'vitest';
import { makeDevice, queue, settle, world } from '../test-support/devices.js';

// Audit F-01: the pull saved sync-state.json (new seq) before records.json. A kill between the two left a record
// older than seq, and every later pull raised a coverage alarm until another device edited the note.
describe('a pull killed between its two device-store saves', () => {
  async function pulledUpdate(prefix: string) {
    const { slatio, fake, a, b } = await world(prefix, { instant: true });
    a.io.setText('n.md', 'one\n'); queue(a, { kind: 'upsert', path: 'n.md' });
    await settle([a, b], slatio);
    const recordsBefore = (await b.files.read('records.json'))!;
    a.io.setText('n.md', 'two\n');
    expect((await a.runtime.push({ kind: 'upsert', path: 'n.md' })).status).toBe('pushed');
    await slatio.checkpoint();
    return { slatio, fake, b, recordsBefore };
  }

  it('writes records.json before the state save that advances seq', async () => {
    const { slatio, fake, b, recordsBefore } = await pulledUpdate('f1-order');
    const write = b.files.write.bind(b.files);
    const atStateSave: Array<{ seq: unknown; records: string | null }> = [];
    b.files.write = async (name: string, text: string) => {
      if (name === 'sync-state.json') atStateSave.push({ seq: (JSON.parse(text) as { seq: unknown }).seq, records: await b.files.read('records.json') });
      return write(name, text);
    };
    const seqBefore = (JSON.parse((await b.files.read('sync-state.json'))!) as { seq: unknown }).seq;
    expect((await b.runtime.pull()).status).toBe('ok');
    const advancing = atStateSave.filter(save => save.seq !== seqBefore);
    expect(advancing.length).toBe(1);
    expect(advancing[0]!.records).not.toBe(recordsBefore);
    expect(advancing[0]!.records).toBe(await b.files.read('records.json'));
    // A kill right after that save: the restarted device pulls cleanly.
    b.files.write = write;
    const restarted = await makeDevice('B', fake, slatio, undefined, undefined, { files: b.files, io: b.io });
    expect((await restarted.runtime.pull()).status).toBe('ok');
    expect(restarted.runtime.trustStatus().alarmed).toBe(false);
  });

  it('heals a device already left with records older than its state', async () => {
    const { slatio, fake, b, recordsBefore } = await pulledUpdate('f1-heal');
    expect((await b.runtime.pull()).status).toBe('ok');
    expect(b.io.text('n.md')).toBe('two\n');
    await b.files.write('records.json', recordsBefore);
    const restarted = await makeDevice('B', fake, slatio, undefined, undefined, { files: b.files, io: b.io });
    expect((await restarted.runtime.pull()).status).toBe('ok');
    expect((await restarted.runtime.pull()).status).toBe('ok');
    expect(restarted.runtime.trustStatus().alarmed).toBe(false);
    expect(b.io.text('n.md')).toBe('two\n');
  });
});
