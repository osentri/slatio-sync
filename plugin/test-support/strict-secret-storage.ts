// Mirrors Obsidian's SecretStorage: setSecret rejects any id that is not lowercase alphanumeric with optional dashes.
export const OBSIDIAN_SECRET_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export class StrictSecretStorage {
  readonly values = new Map<string, string>();
  getSecret(key: string): string | null { return this.values.get(key) ?? null; }
  listSecrets(): string[] { return [...this.values.keys()]; }
  setSecret(key: string, value: string): void {
    if (!OBSIDIAN_SECRET_ID.test(key)) throw new Error('Secret ID must be lowercase alphanumeric with optional dashes');
    this.values.set(key, value);
  }
}
