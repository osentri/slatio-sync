import { describe, expect, it } from 'vitest';
import { b32, newVaultId } from '../../packages/sync-format/src/index.js';
import { createRuntime } from '../src/runtime.js';
import { memoryFileStore } from '../src/file-store.js';
import type { SyncSettings } from '../src/settings.js';
import { FakeCouch } from '../test-support/fake-couch.js';
import { memoryVault } from '../test-support/memory-vault.js';
import { SimSlatio } from '../test-support/sim-slatio.js';

describe('SimSlatio acceptance support', () => {
  it('serves signed checkpoints, key rotation, file writes, and tombstones to a runtime', async () => {
    const fake = new FakeCouch('sim-vault');
    const slatio = new SimSlatio(fake);
    const vid = await slatio.init();
    await slatio.checkpoint();
    const io = memoryVault();
    const files = memoryFileStore();
    const settings: SyncSettings = {
      couchUrl: 'https://couch.test',
      deviceId: '',
      ovid: '',
      dbName: fake.dbName,
      username: 'device',
      vaultId: vid,
      deviceName: 'simulated device',
    };
    const deviceId = b32(newVaultId());
    const makeRuntime = async () => {
      const custody = await slatio.custody();
      return createRuntime({
        settings,
        secrets: {
          get(name: string): string | null {
            if (name === 'password') return 'simulated-password';
            if (name === 'vaultKeys') return custody.vaultKeys;
            if (name === 'authorityPublic') return custody.authorityPublic;
            return null;
          },
        },
        files,
        io,
        transport: fake,
        now: () => Date.now(),
        deviceId,
        maxFileBytes: 200 * 1024 * 1024,
      });
    };
    let runtime = await makeRuntime();

    const initialPull = await runtime.pull();
    expect(initialPull.status).toBe('ok');
    expect(io.list()).toEqual([]);

    const expected = 'Acceptance text with byte-preserving UTF-8: café 🧭\n';
    await slatio.agentWrite('notes/acceptance.md', expected);
    await slatio.checkpoint();
    const afterWrite = await runtime.pull();
    expect(afterWrite.status).toBe('ok');
    expect(io.text('notes/acceptance.md')).toBe(expected);
    expect(await io.read('notes/acceptance.md')).toEqual(new TextEncoder().encode(expected));

    await slatio.rotateKey();
    await slatio.checkpoint();
    runtime = await makeRuntime();
    const afterRotation = await runtime.pull();
    expect(afterRotation.status).toBe('ok');

    await slatio.agentDelete('notes/acceptance.md');
    await slatio.checkpoint();
    const deleted = await runtime.pull();
    expect(deleted.status).toBe('ok');
    expect(deleted.trashed).toBe(1);
    await expect(io.exists('notes/acceptance.md')).resolves.toBe(false);
    expect(io.trashList.map(item => item.path)).toEqual(['notes/acceptance.md']);
    expect(io.trashList[0]?.bytes).toEqual(new TextEncoder().encode(expected));
  });
});
