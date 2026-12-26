import type { DeviceLocal } from '../src/device-store.js';

/** In-memory DeviceLocal (stands in for per-vault localStorage). */
export class MemoryDeviceLocal implements DeviceLocal {
  private data = new Map<string, string>();
  load(ovid: string): string | null { return this.data.get(ovid) ?? null; }
  save(ovid: string, value: string | null): boolean {
    if (value === null) this.data.delete(ovid); else this.data.set(ovid, value);
    return true;
  }
  snapshot(): string { return JSON.stringify([...this.data.entries()].sort()); }
}
