# Architecture

Audience: contributors and reviewers. Status: design phase. Nothing is built yet.

## Overview

Slatio Sync is an Obsidian plugin. It syncs a vault through CouchDB in Slatio Sync format v1. The plugin talks to CouchDB directly. It does not keep a local PouchDB replica. The Slatio server issues keys and per-device CouchDB logins through a one-time pairing link. The Slatio server also serves the same vault to AI agents.

Key choices:

- A new storage format, designed for this plugin, instead of the LiveSync v2 format. See [decision 0002](decisions/0002-slatio-sync-format-v1.md).
- One shared format library for the plugin and the Slatio server, so they cannot drift.
- Revision-checked writes (`_rev`), three-way merge for Markdown, and conflict copies when a merge is not safe.
- One sync backend per vault: LiveSync or Slatio Sync. See [decision 0013](decisions/0013-sync-backend-per-vault.md).

## Components

| Component | Where | Job |
|---|---|---|
| Format library `@slatio/sync-format` | shared package, used by plugin and Slatio | Record and chunk encode/decode, FastCDC chunking, key derivation, HMAC ids, test vectors. WebCrypto only; no Node-only APIs so it runs in Obsidian mobile. Built in Phase 1 (`packages/sync-format`); its vectors are checked in Node, by an independent Python verifier and inside Obsidian. |
| Vault watcher | plugin | Vault events (`create`, `modify`, `delete`, `rename`) after `workspace.onLayoutReady`; startup scan for changes made while Obsidian was closed; suppress echoes of its own writes by content hash. |
| Local sync state | plugin, per device | Per file: file id, path, last synced `_rev`, last synced content hash, last synced text for Markdown (the merge base). Stored device-local in IndexedDB (`slatio-sync-device`, keyed by the Obsidian app id and the vault binding ID, because every vault of one Obsidian app shares IndexedDB), never in the vault folder. State of 0.0.80 and earlier, keyed by the binding ID alone, moves once, only into a vault that holds every tracked file; otherwise that vault starts empty, so a note deleted but not yet sent, or deleted while the plugin was off, comes back after this one upgrade. Last `_changes` seq. |
| Remote client | plugin | CouchDB HTTP through Obsidian `requestUrl`: `_changes` long-poll, `_bulk_get`, revision-checked `PUT`, `_bulk_docs`. |
| Merge engine | plugin | Three-way merge for Markdown (diff-match-patch, base = last synced text); key-level merge for `.canvas` and JSON; binaries never merge. |
| Scheduler | plugin | Foreground: long-poll `_changes` plus push on save (debounced 1-2 s). Mobile: catch-up on app open and resume; no background promise. |
| Pairing client | plugin | `obsidian://slatio-sync` handler, paste field, ECDH key pair, code display, secret storage. |
| UI | plugin | Ribbon icon with state, desktop status chip, on phones and tablets a button in each open note's header, Slatio Sync panel, settings tab, pairing dialogs, large-change dialog, notices, commands. Not built: conflict review modal. |
| Slatio format adapter | Slatio server | Slatio storage seam: `VaultStore` under the CouchDB adapter with two implementations, `LiveSyncStore` and `SlatioSyncStore` (format v1 through the vendored format library). Slatio holds each Slatio Sync vault's keys and signs checkpoints. Both stores stay; each vault uses one, set once. |
| Converter | Slatio server | One-time LiveSync-to-format-v1 copy with catch-up runs. |
| Pairing service | Slatio server | Pairing sessions, approval, sealed key bundle, per-device CouchDB logins, device registry, revoke. |
| Device status channel | plugin | `plugin/src/status-channel.ts`: writes `st:<deviceId>` after a verified `sm:slatio` marker, reads `sn:` notices and the other devices' `st:` documents (their waiting file count), keeps seq, shown and dismissed ids and a 20-entry log in the device store. Sync never awaits it. See `STATUS-CHANNEL.md`. |
| Devices page | Slatio UI | Pair a device (link, QR, countdown), Allow with code, list and remove devices. |

## Diagram

```mermaid
flowchart LR
  subgraph Device["Obsidian device (plugin)"]
    W["Watcher"]
    S["Local state"]
    M["Merge engine"]
    R["Remote client"]
    P["Pairing client"]
  end
  DB[("CouchDB<br/>format v1 database")]
  subgraph Server["Slatio server"]
    A["Format adapter"]
    PS["Pairing service"]
    C["Converter"]
    T["Agent tools"]
  end
  W --> S
  S --> M
  M --> R
  R <--> DB
  P -- "claim, result" --> PS
  PS -- "pairing link (QR or paste)" --> P
  A <--> DB
  C --> DB
  T --> A
```

## Sync backend per vault (D13)

Slatio supports two sync backends and keeps both.

| | LiveSync vault | Slatio Sync vault |
|---|---|---|
| Device plugin | Self-hosted LiveSync | Slatio Sync |
| Database format | LiveSync v2 (Commonlib adapter) | Slatio Sync format v1 (format library adapter) |
| Device setup | LiveSync setup URI | Pair a device (link or QR, 6-digit code) |
| Slatio UI | Vault settings; no Devices page | Devices page, Pair dialog, device removal, key epoch change |
| Agent tools | All Slatio tools | All Slatio tools, same behaviour |

Rules:

- The backend is chosen once, when a vault is added to Slatio. It is stored with the vault connection and shown read-only afterwards.
- There is no toggle on an existing vault. Moving a LiveSync vault to Slatio Sync means creating a new Slatio Sync vault with its own database. The LiveSync vault stays unchanged until it is retired.
- Slatio picks the adapter per vault. Tools, index, search and agent access work the same on both backends.
- The LiveSync backend stays supported. Its Commonlib pin, release watch and adapter tests remain.

## Sync engine

The pattern follows the Apple CloudKit model (change token, durable local state, "save fails, fetch, merge, retry"), mapped onto CouchDB.

- **Pull.** Follow `_changes` from the stored seq. For each changed record: if the local file still equals the last synced hash, write the remote version to disk and record a new base. If the local file also changed, merge.
- **Push.** On a local change, upload missing chunks first, then write the record with the last synced `_rev`. CouchDB answers 409 if another client wrote first. The client then fetches, merges with the stored base and writes again. No CouchDB conflict branches are created. Offline edits wait in a queue and follow the same 409 path when back online.
- **Renames.** The record keeps its file id and changes `path`. A rename on one device and an edit on another merge into one record.
- **Renames outside Obsidian.** Renames made outside Obsidian arrive as a delete plus a create (spike S1). The engine pairs a delete and a create with the same content hash that arrive within a few seconds and treats them as a rename, so the file keeps its id.
- **Same path, two new records.** Treated as a conflict. Markdown merges if both are new short notes with the same content. Otherwise both are kept: the server's version keeps the name and the local version, never synced from this device, gets the conflict copy name.
- **Deletes.** A delete from another device always moves the file to the vault's `.trash` folder, whatever Obsidian's deleted files setting says. The old file of a synced rename goes there too.
- **Held records.** A record that cannot be applied now is kept in the sync state by file id (`held`). The seq moves on, and each pull asks for the held records by id.
- **Purge guard.** A purged delete record sends no change. While the header cut-off is above 0, each pull asks by id for the files it knows that the checkpoint does not list; only `not_found` counts (FORMAT.md section 10).
- **Startup scan.** Once per start, after the first successful pull, local files are compared with the sync state. Untracked files are pushed, except paths whose latest record is a tombstone; orphaned old paths count as tracked. Tracked files with changed content are pushed. A tracked file becomes a delete, or a rename when one untracked file has the same content hash, only when all of these hold: it is absent from two listings 1.5 s apart (a size change between them queues no deletes or renames); it does not exist on disk; no iCloud placeholder exists; at most 10 are missing in the pass (`SCAN_DELETE_CAP`); the brake (more than 20 and over 25% of tracked) is not tripped; and the push re-checks the disk and the iCloud placeholder before writing the tombstone (shared `isReallyGone`); a delete that finds either is `skipped`, which is final: no tombstone, no retry, not stuck. This also covers deletes replayed from `pending.json`. While the brake, the cap or an unstable listing suppresses deletes and renames, untracked files whose hash matches an absent tracked note are held and counted (`heldRenameCandidates`), not uploaded. If any tracked file has no record (records.json missing or damaged), the scan first pulls again; it is skipped with a notice only if records are still missing. A second note whose name differs only in letter case from a synced note is renamed to a case-conflict name and both sync. A file that differs only because its folder changed case is not uploaded (counted in a notice). More than 20 modified notes and over 25% of tracked queue nothing until you approve them with **Send changes** in the large-change dialog, which approves exactly the paths it lists. Unreadable files are skipped alone. Files over 50 MB are hashed one at a time; others four at a time.
- **Safety brake.** If one pass would overwrite or delete more than 20 local files and more than 25% of the vault, the engine pauses and shows the large-change dialog. Scan pauses offer **Not now**, **Restore from Slatio** and **Send changes**; pull pauses (other devices' changes) offer **Not now** and **Apply changes**. Approval is bound to the exact paths and content hashes (scan) or record revisions (pull) shown in the dialog, and lives in memory only. **Rescan vault now** does not lift a brake. Files that Obsidian has not listed (for example copied in Finder) are checked after the startup scan, before a manual rescan and every 10 minutes (`plugin/src/unlisted.ts`); the plugin asks Obsidian to pick them up and lists the ones it still does not see under **Not synced**. Open: keeping both versions, and a Review action (not built). Mass changes made while Obsidian is running are not braked yet. Local pushes still go out while a pull brake is held.
- **Case collisions.** Paths that differ only by case are detected before writing on macOS and iOS. Both are kept under distinct names and reported. A letter-case rename made on the server arrives as a new record plus a delete of the old one: the new record takes over the old one's file and merge base, and waits up to 2 minutes for the delete if it comes first.
- **Large files.** Mobile skips files over 50 MB and desktop skips files over 200 MB, with a visible note. These limits are to be confirmed in spike S1.

## Encryption and keys

Encryption model: server-trusted, not end-to-end. Notes are encrypted in transit and at rest in CouchDB. Your devices and the Slatio server hold the keys. Slatio reads notes to serve agents, so it holds the vault key and can read notes. The CouchDB host, its disk and its backups see only ciphertext, random ids and rough sizes. They see no file names.

- **Vault key.** Random 256-bit key, created by Slatio when the format v1 database is created. Users never see it.
- **Subkeys.** Per key epoch, `contentKey`, `idKey` and `hashKey` come from HKDF-SHA-256 over the vault key. Chunk ids depend on `idKey`, so a new epoch also changes ids.
- **On the device.** The vault key, CouchDB password and device token are stored in Obsidian's secret storage. The device's long-term private key, which receives later vault keys (FORMAT.md section 9), is a non-extractable key in IndexedDB. The device identity (login name, database, URL, device ID, device name) is in device-local storage for the vault. After the device is paired (an unpaired or copied folder keeps what it had until it is paired), `data.json` holds only the vault and binding IDs, log level and device markers, and none of it is secret or device-bound state.
- **Recovery.** A printed Recovery Kit holds a random recovery key and vault id. The recovery key unwraps the vault key and the authority key from the recovery key-wrap record if the Slatio server is lost.

Integrity: Slatio signs the vault header and the checkpoint with a vault authority key. Devices pin its public key. Each record carries a generation counter.

- A record with an implausibly high generation (a hostile paired device) is not accepted, and a device that is not behind the checkpoint overwrites it with its next write of that file ([FORMAT.md](FORMAT.md) section 4.2).

Details: [FORMAT.md](FORMAT.md) (record layout, key derivation, test vectors) and [SECURITY.md](../SECURITY.md) (threat model).

## Pairing

Model: Bluetooth-style numeric comparison, with key transfer to a key the new device proves it holds. Slatio is the trusted side. The owner approves the device in Slatio's authenticated UI.

Flow:

1. The owner presses "Pair a device" in Slatio. Slatio creates a pairing session with a random token. Slatio stores only the token hash. The session expires after 10 minutes.
2. The plugin reads the link and creates an ephemeral ECDH P-256 key pair. It sends the token and its public key to Slatio. Slatio marks the session as claimed (single use) and returns its own ephemeral public key.
3. Both sides compute the same 6-digit code. The device shows it. Slatio shows it next to the device name, for the owner to compare.
4. On Allow, Slatio creates a CouchDB login for this device, derives a shared key and seals the key bundle with AES-256-GCM. The plugin receives only ciphertext and then stores the secrets.

The sealed bundle also carries the vault's authority public key, which the device pins. The device registers a long-term device public key, used for key wraps.

Abuse controls: 10-minute expiry, single use, rate limit on claim per IP, no approval without the code on screen, pairing events in the activity log without tokens. A leaked link alone gives an attacker nothing. The attacker's code and device name show in Slatio, and the owner does not allow them.

Full protocol: [PAIRING.md](PAIRING.md) (implemented; live proof on a real vault is pending). The manual developer connection is now under Advanced; pairing is the normal path (decision 0016).

## Conflicts

Rule: never lose a word, never interrupt.

| Case | Result | User sees |
|---|---|---|
| Same content on both sides | nothing to do | nothing |
| Markdown, edits in different places | three-way merge with the stored base | nothing |
| Canvas or JSON, different keys changed | key-level merge | nothing |
| Rename on one device, edit on another | one record, new name, merged text | nothing |
| Markdown, same lines changed differently | newest edit stays in the note; other version saved as a sibling copy `Note (conflict, <device name>, <date time>).md` | one quiet notice; conflict count on the status icon |
| Edit on one device, delete on the other | the edit wins; the note comes back | notice "Restored 1 note that was edited on another device" |
| Binary file changed on both | both kept, sibling copy | notice |
| Safety brake triggered | nothing overwritten | large-change dialog: **Not now**, **Restore from Slatio**, **Send changes** (scan) or **Apply changes** (pull) (built). Open: keep both and review. |

Review modal (open, not built): lists conflicts. Each item would have a side-by-side view with "Keep this", "Keep other" and "Keep both". Today the panel lists kept copies with "Open copy" and "Dismiss all". Conflict copies are ordinary notes, so Slatio search and agents can find them. Slatio tags them in results.

## Performance targets

| Measure | Target |
|---|---|
| Edit on one foreground device visible on another foreground device | p50 ≤ 2 s, p95 ≤ 5 s |
| Plugin write visible in Slatio's live index | ≤ 5 s |
| Phone catch-up after one day offline, 50 changed notes | ≤ 5 s after opening Obsidian |
| First full download of the vault (~2,300 notes) on a phone over Wi-Fi | ≤ 2 minutes (baseline size measured in spike) |
| Upload after a one-line edit to a 5 MB file | ≤ 2 chunks |
| Startup work on the main thread | ≤ 300 ms |
| Memory on iOS during normal sync | ≤ 150 MB |
| Data loss in chaos test | Target: zero; status: verified for phase 1 (no deletes or renames) on all 25 seeds, including the ledger check; phase 2 (deletes and renames) runs 15 seeds with none listed as known failing; see plugin README |

## v2 plan

Format v1 already reserves what each v2 item needs. v2 adds code and record types, not a new format.

| v2 item | What it does | What format v1 reserves now | Depends on |
|---|---|---|---|
| V2-1 Settings and plugin sync | Sync chosen parts of `.obsidian`: settings, hotkeys, themes, snippets, plugin list and plugin files, per device group | Record type `cfg`; exclusion rules for device-only files such as `workspace.json` | v1 stable on all devices |
| V2-2 Other transports | S3-compatible object storage and peer-to-peer on a local network, as alternatives or backups to CouchDB | Self-contained encrypted objects; content-addressed chunk ids; compare-and-swap record writes | v1 stable; spike on S3 conditional writes |
| V2-3 Sharing a vault or folder | Invite another Obsidian user to a shared folder or vault, read or write | Key-wrap record type `kw`; folder key slot in records; member list record `mem` | Per-person accounts in Slatio |
| V2-4 Real-time co-editing | Two devices or people typing in one open note see each other live | Record type `yl` (per-note CRDT update log); snapshot stays the source for Slatio and agents | V2-3 for multi-person |
| V2-5 Public release | Obsidian community plugin store | Nothing in the format; needs disclosure text, plugin review and docs | v1 stable for 30 days on the owner's devices |

Order: V2-1, V2-5, V2-2, V2-3, V2-4 ([decision 0012](decisions/0012-v2-order.md)). Each v2 item needs its own short spec and approval before build.
