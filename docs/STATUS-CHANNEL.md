# Slatio status channel v1 (device status and server notices over CouchDB)

Status: APPROVED by Alex 2026-11-26. Format library built: `packages/sync-format/src/status.ts`, vectors `vectors/status-v1.json`. FORMAT.md section 4.7 reserves sm:, st:, sn:. Plugin side built in v0.5.0 (`plugin/src/status-channel.ts`); server side shipped in slatio 0.2.3 (2026-11-27).

Extended 2027-01-01: the vault's other devices read `st:`, and a fresher `pending` while files wait (sections 2, 5 and 6).

## 1. Purpose and limits

Slatio sees what each paired device is doing, and can tell a device a few fixed things. Sync never depends on it. No note paths, titles or content ever enter it.

Applies to Slatio Sync vaults only. A vault in manual mode (no Slatio) gets nothing written.

## 2. Where it lives

Inside the vault's own database. No new database, no new login, no pairing change. A device login already reaches only its own vault database.

| Document id | Writer | Readers | Content |
|---|---|---|---|
| `sm:slatio` | Slatio | devices | Marker and settings. Signed, not encrypted. |
| `st:<deviceId>` | that device only | Slatio and the vault's other devices | Latest status of one device. Encrypted. |
| `sn:<deviceId>` | Slatio | that device | Notices for one device. Encrypted and signed. |
| `sn:all` | Slatio | all devices of the vault | Notices for every device. Encrypted and signed. |

`<deviceId>` is the id Slatio assigns at pairing (26 base32 characters, already in the bundle). It is the id of each connected plugin. One database holds any number of clients; a new client adds one `st:` document and nothing else changes.

New reserved prefixes `sm:`, `st:`, `sn:` are added to FORMAT.md section 4.7. `t` is `sm`, `st` or `sn`; none is a known record type, so `docKind` already returns `skip`. They are never part of the checkpoint, never deletions for the safety brake.

## 3. Envelope

Encrypted documents (`st:`, `sn:`):

```json
{ "_id": "st:<deviceId>", "t": "st", "v": 1, "kid": "<vault key id>", "n": "<12 byte nonce>", "ct": "<AES-256-GCM ciphertext>" }
```

- Key: `HKDF-SHA-256(vault key[kid], salt = vid, info = "slatio status v1" || _id)`. A different key per document.
- AAD: length-prefixed `_id`, `t`, `v`, `kid`. A ciphertext cannot move to another document.
- Plaintext at most 3 KB. Whole document at most 4 KB.

Signed documents (`sm:`, `sn:`) add `"sig"`: ECDSA P-256 by the vault authority key over `"slatio status v1" || _id || v || (ct or canonical body)`. Devices verify with the authority key they pinned at pairing. A device that holds the vault key still cannot forge a notice.

Byte layouts (clarification, built in `status.ts`; the `||` of the text above is LP, FORMAT.md section 2):
- Per-document key: `HKDF(ikm = vault key[kid], salt = vid raw bytes, info = LP("slatio status v1", _id))`, 32 bytes, AES-256-GCM. The info is not a subkey of FORMAT.md section 3.2.
- AAD: `LP("slatio-sync/v1", _id, t, v, kid)`, the same AAD as the other encrypted documents.
- Plaintext: canonical JSON (JCS), no padding. The reader requires the same bytes back.
- Signature input: `LP("slatio status v1", _id, v, data)` with `v` as decimal text; `data` is `ct` as b64u text for `sn:`, and JCS of `body` for `sm:`. ECDSA P-256, SHA-256, 64-byte P1363 signature.
- Size: plaintext at most 3,072 bytes; whole document at most 4,096 bytes of JSON without `_rev`. The 4 KB limit binds first: the envelope and base64url take about 100 bytes, so a status of about 2.9 KB is the practical maximum.

## 4. Marker `sm:slatio`

```json
{ "_id": "sm:slatio", "t": "sm", "v": 1,
  "body": { "managed": true, "minWriteSeconds": 300, "latestPlugin": "0.0.50", "minPlugin": "0.0.40", "issuedAt": "<ISO>" },
  "sig": "<authority signature>" }
```

A plugin writes status only after it has read a marker with a valid signature. No marker, or a bad signature: write nothing, show nothing. Slatio removes the marker when it disconnects a vault.

## 5. Device status (plaintext of `st:`)

```json
{ "v": 1, "dev": "<deviceId>", "client": "obsidian-plugin", "seq": 412,
  "plugin": "0.0.50", "platform": "ios", "at": "<device time, informational>",
  "state": "ok | work | wait | attn | stop",
  "reason": null,
  "lastPullAt": "<ISO|null>", "lastPushAt": "<ISO|null>", "checkpointGen": 118,
  "pending": 0, "conflicts": 0, "brakeFiles": 0, "skippedLarge": 0,
  "ack": ["<notice id>"],
  "log": [ { "at": "<ISO>", "state": "attn", "reason": "brake" } ] }
```

- Fixed field list. Slatio refuses a document with any other field.
- `reason` is one of: `brake`, `conflicts`, `offline`, `integrity`, `storage`, `copied_vault`, `needs_repair`, or null.
- `seq` rises by one per write and is kept in device-local state, not in the vault folder. Slatio accepts a report only if `seq` is above the last accepted value for that device and at most 10000 above it; the floor survives restarts. First report: any value in 1 to 2147483647. The format refuses a `seq` above 2147483647 (`MAX_SEQ` in `status.ts`).
- Before every write, the device reads its own `st:<deviceId>` (one GET, which also supplies the `_rev` for the PUT). A missing document (404) counts as no earlier seq. One rule decides which stored seq counts, and both the normal and the 409 path use it. A stored seq counts only if it decrypts, is below the adoption ceiling of 1000000000, and, when the device's local seq is above 0, is at most local seq + 10000. A counting stored seq is always exceeded. A stored seq that does not count is overwritten: the device writes local seq + 1. The format refuses any seq above 2147483647 (`MAX_SEQ` in `status.ts`). The device never writes a seq at or below a stored seq that counts. Slatio's server window: it accepts a report only if its seq is above the last accepted seq and at most 10000 above it. It re-anchors when a device sends 3 reports in a row above that window, each strictly higher than the previous and within 10000 of it. So a device that overshoots recovers by itself after three writes; the numeric ceiling is the only real jam. A failed read counts as a failed write: no write, and after five failures one attempt an hour. A new device id (re-pair) starts at 1. Cost: one extra GET per write; writes are at least 300 s apart (30 s while files wait, section 6) and capped at 300 a day.
- `dev` must equal the id in `_id`.
- Slatio takes "last seen" from its own receive time, never from `at`.
- Value rules (clarification, built in `status.ts`): `client` matches `^[a-z-]{1,32}$`; `platform` matches `^[a-z]{1,16}$`; `plugin` is `x.y.z`; times are ISO 8601 UTC with `Z`; `seq`, `checkpointGen`, `pending`, `conflicts`, `brakeFiles`, `skippedLarge` are integers of at least 0 (not null); `ack` holds at most 30 notice ids (shortcut: the largest status that fits the 3 KB plaintext with 20 log entries; the plugin sends the newest 30, raise it only if the 3 KB cap changes).

## 6. Write cadence

- On a change of `state` or `reason`: write 5 seconds after the first change, with the state current at that moment. A change that comes while that timer runs does not restart it.
- While files wait (`pending` above 0), the `work` and `wait` states with no reason follow the 30 s rule below instead: a flip between them is not written within 30 s of the last write, and the next cycle writes the current state. `ok`, `attn`, `stop` and any state with a reason are written at the 5 second mark.
- Every write is preceded by a read of the device's own `st:` document (section 5).
- Otherwise: only after a sync cycle, and only if `minWriteSeconds` (300, never less) passed since the last write. While `pending` is above 0 and the content changed since the last write, the gap is 30 s instead, as long as fewer than 200 writes were made today; from 200 on the normal gap applies. Unchanged content (a stuck file) keeps the normal gap, so it does not write every 30 s.
- Reading the other devices: after a sync cycle with a valid marker, the plugin lists the `st:` documents when it is the first time this session, the pull had changes, the last sum was above 0, or 5 minutes passed; never more than once in 5 s. It skips its own document and adds up `pending` of the reports whose `at` is within 10 minutes of the device clock. A document that does not open is ignored. A failed read keeps the last sum, which drops to 0 once it is 10 minutes old. The plugin never writes the other devices' count into its own status.
- Idle device: no writes. No timers of its own. iPhone: only while Obsidian runs.
- Hard cap 300 writes a day per device; beyond it, state changes only. State changes follow neither the daily cap nor the 300 s gap.
- Own error handling and a 5 second timeout. Never awaited by sync. On failure drop it and let the next cycle send fresh state; after 5 failures, one attempt an hour. On 409, re-read and write once.

## 7. Notices (plaintext of `sn:`)

```json
{ "v": 1, "messages": [ { "id": "<16 random bytes, base32>", "type": "update_available",
  "params": { "version": "0.0.50" }, "createdAt": "<ISO>", "expiresAt": "<ISO>" } ] }
```

| `type` | `params` | Plugin shows |
|---|---|---|
| `update_available` | `version` | Panel message |
| `maintenance` | `from`, `until` | Panel message |
| `action_needed` | `code` from the list below | Panel message, Needs you |
| `security` | `code` from the list below | Panel message and a toast |

Approved codes (the plugin owns the wording; the text below is what the plugin shows):

| `type` | `code` | Plugin shows |
|---|---|---|
| `action_needed` | `plugin_too_old` | Update Slatio Sync on this device. |
| `action_needed` | `notes_held_back` | Some notes are held back by a safety check. Ask your admin to open Slatio. |
| `security` | `device_paired` | A new device was paired with this vault. If you did not expect it, tell your admin. |
| `security` | `server_data_check_failed` | The sync database failed a safety check (it looks older or changed). Ask your admin before relying on sync. |

- The plugin owns all wording. No free text, no links, no device names or paths from the server. A code carries no other data.
- An unknown `type` or `code` is ignored. A code listed under the other type (for example `device_paired` as `action_needed`) is unknown.
- The device remembers notice ids until they expire, with a safety bound of 200 (`SHOWN_MAX`), never shows one twice, and ignores expired ones.
- The device confirms by listing the id in `ack` of its status.
- Removal of a device is not a notice: Slatio deletes its login, and the plugin shows the removed message as today.
- Clarification (built in `status.ts`): a message with an unknown `type` is dropped whole; a known type with a bad `params` shape refuses the document; a message past `expiresAt` is not shown. `messages` holds at most 10.
- The library lists the same codes (`ACTION_NEEDED_CODES`, `SECURITY_CODES` in `status.ts`, and `verify_status.py`). Adding a code means changing this table, both lists, and the plugin wording in `plugin/src/notices.ts`.

## 8. Rotation and cleanup

| What | Rule |
|---|---|
| Status | One document per device, overwritten. History is `log`, a ring of the newest 20 state changes. |
| Notices | At most 10 per document. Slatio drops acknowledged and expired ones. `sn:all` entries leave on expiry. |
| Old revisions | CouchDB compaction. Slatio requests compaction weekly if the server does not auto-compact. `_revs_limit` is not changed: it also governs note conflicts. |
| Removed device | Slatio deletes its `st:` and `sn:` documents, with the server administrator, best effort. |
| Disconnected vault | Slatio removes `sm:slatio`; devices stop writing. |
| Deleted vault | The database goes, and the status with it. |
| Restore from backup | Old status documents are ignored by `seq` and age. |
| Key epoch change | New writes use the new `kid`; Slatio rewrites `sn:` documents. |

No deletes in normal operation, so tombstones do not accumulate.

## 9. Write rule (`_design/slatio-guard`, installed by Slatio)

Shipped in 0.0.23 (slatio master a027568). Two CouchDB identities act on each vault:

- **Database user**: the scoped login Slatio connects as for the vault (`resolveVaultForOperator`).
- **Server administrator**: the `server_admin` connection on the same CouchDB origin as the vault (`resolveAdminForOperator`).

| Operation | Identity | Where |
|---|---|---|
| Guard `_design/slatio-guard` written at start, only when its source differs | server administrator | `installStatusChannel` |
| Marker `sm:slatio` written at start when missing, unverified or outdated | server administrator | `installStatusChannel` |
| Marker `sm:slatio` read at start | database user | `installStatusChannel` |
| Marker `sm:slatio` deleted on disconnect | server administrator | `removeStatusMarker`, `removeChannelMarkers` |
| Notices `sn:*` written when the sync store opens and on each device status change | server administrator | `publishNotices` |
| Weekly `_compact` | server administrator | `compactDueVaults` |
| Device status `st:<device>` written | that device's own login | device plugin |
| Device status read (store) | database user | `SlatioSyncStore` on the scoped client |
| `st:<device>` and `sn:<device>` deleted on device removal (best effort) | server administrator linked to the vault (`serverAdminId`) | `removeDeviceLogin` → `removeStatusDocs` |

No server administrator on that origin:

- Start logs `status channel <vault>: failed: no server administrator connection for this CouchDB server; the status channel stays off`. Nothing is written: no guard, no marker.
- Weekly compaction is skipped; start already logged the reason.
- Disconnect logs `marker not removed: no server administrator connection`.
- Notices are not written, with no log line.
- Device removal refuses with `A managed vault with a server administrator connection is required.` when the vault has no linked `server_admin`.
- Reads and device status writes are unchanged. The guard is absent, so the server enforces nothing on `st:` in that state.

Source of truth: `src/apps/vaults/sync/status-channel/guard.ts` in the Slatio repository (`GUARD_SOURCE`). It is stricter than the first draft of this section: it also refuses a document whose `t` is not `st`, any attachment, and any design document written by a device. A device login may not write the server's own vault records (`vault:`, `cpp:`, `kw:`) either; devices only read them (Slatio 0.0.162). The size check counts the UTF-8 bytes of the document without `_rev`.

```js
function (newDoc, oldDoc, userCtx) {
  var m = /^(sm|st|sn):/.exec(newDoc._id);
  if (!m) {                                         // vault records: untouched, except design docs and server records
    if (/^(vault:|cpp:|kw:)/.test(newDoc._id) && /^dev-.{12}-[a-z2-7]{26}$/.test(userCtx.name || '')) throw({ forbidden: 'server only' });
    if (/^_design\//.test(newDoc._id) && userCtx.roles.indexOf('_admin') < 0) throw({ forbidden: 'design docs are server only' });
    return;
  }
  if (userCtx.roles.indexOf('_admin') >= 0) return; // Slatio
  if (m[1] !== 'st') throw({ forbidden: 'server only' });
  var dev = newDoc._id.slice(3);
  if (!/^[a-z2-7]{26}$/.test(dev) || !userCtx.name || userCtx.name.slice(-27) !== '-' + dev)
    throw({ forbidden: 'own status only' });
  if (newDoc._deleted) throw({ forbidden: 'server removes status' });
  if (newDoc.t !== 'st') throw({ forbidden: 'status type' });
  if (newDoc._attachments) throw({ forbidden: 'status attachments' });
  var body = {};
  for (var k in newDoc) if (k !== '_rev') body[k] = newDoc[k];
  if (unescape(encodeURIComponent(JSON.stringify(body))).length > 4096) throw({ forbidden: 'status too large' });
}
```

Device logins are named `dev-<first 12 of vault id>-<deviceId>` (PAIRING.md section 6), so the name carries the id.

## 10. Slatio side

- Reads `st:` from the change feed it already follows.
- Keeps the latest status per device in memory; persists on state change only.
- A state change becomes one Sync event in Activity.
- `attn` or `stop` appears in Home's attention card. Silence alone never alarms; a quiet device shows "Seen 3 days ago", and `Waiting` only if it last reported pending changes.
- Access shows state, seen, pending, plugin version, last pull and push to Managers and admins.
- Existing devices: on start Slatio installs the guard and marker in each managed vault, with the server administrator (section 9). No re-pairing.

## 11. Threats

| Threat | Answer |
|---|---|
| CouchDB host reads status | Sees ids, sizes and timing only. |
| Device forges another device's status | Blocked by the write rule. |
| Device forges a server notice | Signature fails. |
| CouchDB host replays an old notice or status | Notice ids and expiry; `seq` for status. |
| Compromised Slatio pushes phishing | Fixed types and codes, plugin wording, no links. |
| Status flood | Write cap, size cap, one document per device. |
| Same-vault devices read each other's status | Accepted: they already hold the vault key and every note. |

## 12. Build tests

1. Plugin and Slatio store skip `sm:`, `st:`, `sn:` in pull, checkpoint check, safety brake, index, search and export. An older plugin (0.0.40) does too.
2. Guard: own status allowed; other device, `sn:`, `sm:`, delete and oversize refused; vault records unaffected.
3. Manual mode: no marker, no writes.
4. Bad marker signature: no writes. Bad notice signature: ignored.
5. Channel failure (409, 500, timeout): sync results identical.
6. Unknown field, unknown type, lower `seq`: refused or ignored.
7. Cadence: idle device writes nothing; cap holds.
8. Removal deletes the two documents.

## 13. Not in v1

Remote commands (the server cannot make a device do anything), free-text messages, status for LiveSync vaults, history beyond 20 entries.
