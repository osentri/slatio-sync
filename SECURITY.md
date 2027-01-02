# Security

This text describes version 0.3.0. This threat model describes the design and marks what is not available yet. The format spec is in [docs/FORMAT.md](docs/FORMAT.md) (format v1). Security tests exist and run with the gates: pairing expiry, single use, replay, wrong code, man-in-the-middle, leaked links and log scans (`plugin/test/pair-proofs.test.ts`); header rollback and trust alarms (`plugin/test/trust.test.ts`); checkpoints and header floor (`packages/sync-format/test/`).

## Threat model

| Party | What it can see | What it can do | Mitigation |
|---|---|---|---|
| Your devices | Everything in your vault, plus the vault key, device login and device token | Read and write the vault | Keys in Obsidian secret storage, never in `data.json`; device removal (revokes its CouchDB login); a key epoch change after a removal (from 0.2.0) |
| The Slatio server | Your notes (it reads them to serve agents), the vault key, device registry, pairing sessions | Read and write the vault; create and delete device logins | Inherent to agent access, the same as today. Documented here. Pairing approval is in Slatio's authenticated UI. |
| The CouchDB host and its backups | Ciphertext, random file ids, encrypted paths, rough file and chunk sizes | Delete stored data. Encryption does not stop deletion. Serve old records, hide records, or show devices different sets. | Random ids and encrypted paths; keyed chunk ids (HMAC) so equal content is not linkable; padding of records to 256-byte steps hides exact path lengths. Signed vault header and checkpoint (authority key held by Slatio, pinned on each device); per-record generation counter. Clients detect changes and rollback of known records at once, and hidden or forked data at the next checkpoint check. Deletion and withholding cannot be prevented. Keep separate backups. |
| A network attacker | Encrypted record content and the sealed key bundle; not the vault key | Try to read or alter records in transit; act as the man in the middle while a device pairs | Authenticated encryption (AES-256-GCM) of records and sealed key bundles; per-device logins; single-use pairing tokens; commitment before the pairing code (pairing protocol 2, in plugin releases after 0.1.0; finding G1). Older plugins are exposed while they pair: a party in the middle can search for a matching code. Update the plugin before you pair. Known limit: the device does not learn whether Slatio accepted its code, so a fake server can hand it a bundle of its own ([docs/PAIRING.md](docs/PAIRING.md) section 9). |
| Someone who got a pairing link | The link (a random token, no key, no long-lived credential) | Start a claim on a session that is still open | Expiry after 10 minutes; single use; rate limit on claim per IP; no approval without the 6-digit code on screen. The owner does not allow an unknown device. |
| Someone with a lost or stolen device | Whatever the device holds unlocked, including the vault key and device login | Read the vault while the device login is valid | Remove the device in Slatio, which deletes its CouchDB login at once. This does not take back the vault key the device already holds. From 0.2.0, Slatio then offers a key change (a new key epoch). It protects only data written after it, not what the device already read, nor old ciphertexts in database history and backups. |

Also: a Slatio server compromise exposes the vault, as it does today. The Recovery Kit is for recovery. Keep it offline.

## Encryption model: server-trusted

- Notes are encrypted in transit and at rest in CouchDB. Slatio Sync is not end-to-end encrypted against the Slatio server.
- The two ends of the encryption are your devices and the Slatio server.
- Slatio must read notes to serve AI agents, so it holds the vault key and can read notes.
- The CouchDB host, its disks and its backups see no note content and no file names.
- The CouchDB host still sees ciphertext, random ids and rough sizes.

## Key epochs and device removal

Availability: removing a device is available. From 0.2.0, after a removal the owner can change the vault key (a key epoch change) on the Devices page. It needs the server administrator connection of the CouchDB server.

- The vault key is random. Subkeys for each epoch come from HKDF.
- Removing a device deletes its CouchDB login.
- A key epoch change shows a new recovery key, then rewrites data under a new key in the background and deletes the old chunks when done. Devices paired with an earlier version must pair again once to receive new keys.
- A key epoch change protects data written afterwards only. It cannot take back what a removed device already read, or old ciphertexts in database history and backups.
- Recovery: re-pair any device from Slatio. If the Slatio server is lost, the offline Recovery Kit unwraps the vault key. The Recovery Kit holds a random recovery key that opens the vault key and the authority key.

## Design rules

- Only WebCrypto primitives are used: AES-GCM, HKDF, HMAC, ECDH. No custom primitives.
- The format and the pairing protocol get a security review before implementation.
- Secrets never go into logs, diagnostics or test evidence. The diagnostics copy is redacted.

## Reporting a vulnerability

Report security problems privately to **security@osentri.com**. Do not open a public issue, pull request or discussion for a vulnerability.

Include:

- the product and version (for example Slatio 0.1.0 or Slatio Sync 0.1.0);
- what you found and what an attacker could do with it;
- steps to reproduce, or a proof of concept;
- how to reach you, and whether you want to be named in the fix notes.

Leave out passwords, tokens, vault keys and note contents. Use placeholders.

We read every report and aim to acknowledge it within a few days. We then confirm the problem, fix it and tell you when a fixed release is out. We ask you to keep the details private until then. We make no fixed fix deadline, and we do not run a bug bounty.

## Supported versions

Before 1.0, only the latest 0.x release gets security fixes.
