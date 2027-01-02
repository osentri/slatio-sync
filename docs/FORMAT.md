# Slatio Sync format v1

Status: 1.1, 2026-11-20. Format 1.1 replaces the checkpoint root of 1.0 with an encrypted note list in 256 signed parts, so a device that is ahead of the checkpoint raises no false alarm and Slatio can detect an old copy after a restart (section 4.5). A 1.0 reader skips the 1.1 checkpoint and the part documents as unknown (section 5). The format library `@slatio/sync-format` passed all 1.0 test vectors in Node, in an independent Python verifier and inside Obsidian on macOS; the library and the vectors for 1.1 follow this text. Approved architecture: decision records 0002 (new format), 0003 (own format library) and 0019 (checkpoint note list). See "Review log" for the reviews behind this version.

This document defines how a Slatio Sync vault is stored in a CouchDB database. Any client that follows it can read and write a vault together with the Slatio Sync plugin and the Slatio server. The format library `@slatio/sync-format` implements it. Its test vectors are normative: where this text and the vectors disagree, the vectors win and this text is fixed.

## 1. Goals and limits

Goals:
- The database host cannot read file names, folder structure or content.
- The database host cannot change, swap or roll back a record without clients noticing, and cannot show two devices different vaults without the next full check noticing.
- Every write is checked by revision; no conflict branches.
- Small edits to large files upload little data.
- Keys can be replaced (new epoch) without taking the vault offline.

Limits (stated plainly):
- The host can delete or withhold data. Encryption cannot prevent that; clients detect it and stop destructive actions, and backups are still needed.
- Known limit, the freeze case: a hostile host can keep one device on an old copy that is still correctly signed, with no alarm. The plugin only warns when the device's own accepted writes stay out of signed checkpoints for 15 minutes (log event `checkpoint.own-write-unlisted`), so a device that writes nothing gets no warning. The warning works within one session: a restart forgets the writes it was watching.
- The host sees the number of records and chunks, ciphertext sizes, timing, and which chunks are shared between files of the same vault (deduplication).
- A key epoch change protects data written afterwards. It cannot take back data a removed device already read, or old ciphertexts kept in database history or backups.

## 2. Conventions

- Byte strings in JSON use base64url without padding ("b64u").
- Identifiers use RFC 4648 base32, lower case, without padding ("b32").
- Text is UTF-8. Paths are NFC-normalised, vault-relative, use `/` as separator, keep their case, have no leading or trailing `/`, no empty, `.` or `..` segment, no `\` and no NUL character, and are at most 1,024 bytes.
- Times are integers, milliseconds since the Unix epoch, UTC.
- "HKDF" is HKDF-SHA-256 (RFC 5869). "HMAC" is HMAC-SHA-256. "AES-GCM" is AES-256-GCM with a 96-bit nonce from a cryptographically secure random generator and a 128-bit tag. "ECDH" and "ECDSA" use P-256; ECDSA uses SHA-256 and the 64-byte IEEE P1363 signature encoding.
- `LP(x)` is a 2-byte big-endian length followed by the bytes of `x`. `LP(a, b, …)` is `LP(a) || LP(b) || …`. Strings are UTF-8; integers are written as decimal strings. Values that are b64u or b32 text elsewhere (for example `epk`, `digest`, `fid`) enter `LP` as that text, not as decoded bytes.
- `vid` is 16 bytes. HKDF uses these raw bytes as salt; documents carry `vid` as b32 text.
- Sorting by an identifier means plain byte order of its b32 text. This rule is for identifiers compared as text. Part entries are the one exception: they sort by the raw bytes of the `fid` (section 4.6).
- Canonical JSON is RFC 8785 (JCS). The format uses only null, booleans, integers (no fractions), strings, arrays and objects, so numbers serialise as plain decimal integers.
- Identifier grammar: `fid`, `cid`, `deviceId` are b32 of 16 bytes (26 characters). `kid` matches `^v[1-9][0-9]{0,8}$` in v1.
- All cryptography uses WebCrypto primitives only.

## 3. Keys

### 3.1 Vault keys and epochs

- A vault key is 32 random bytes. Each vault key has a key id `kid` of the form `v<epoch>`, for example `v1`. Epochs start at 1.
- A new epoch has a new random vault key. It is created when the owner removes a device that may be lost, asks for rotation, or a key reaches its use limit (section 3.5). Old epochs stay readable until the rewrite (section 9) has moved all data; then they are retired.
- v2 may add other key ids (for example folder keys for sharing). They use the same envelopes. Records already encrypted under a vault key must be rewritten to move under a folder key; that is a data rewrite, not a format change.

### 3.2 Subkeys per key id

For a vault key `K` with key id `kid` and vault id `vid` (the raw 16 bytes), each subkey is HKDF(ikm=K, salt=vid, info=LP("slatio-sync", "1", purpose, kid)), 32 bytes. For example the `checkpoint` subkey of `v1` has info = LP("slatio-sync", "1", "checkpoint", "v1"):

| Purpose | Subkey | Use |
|---|---|---|
| `record` | `recKey` | AES-GCM of file records |
| `chunk` | `chunkKey` | AES-GCM of chunks |
| `chunk-id` | `idKey` | chunk ids |
| `content-hash` | `hashKey` | file content hashes |
| `checkpoint` | `cpKey` | AES-GCM of checkpoint parts |

### 3.3 Authority key

Slatio holds one ECDSA P-256 authority key per vault. It signs the vault header (section 4.1) and the checkpoint (section 4.5). Its public key reaches each device in the sealed pairing bundle and is printed in the Recovery Kit as a fingerprint: b32 of the first 16 bytes of SHA-256 over the raw public key (65-byte uncompressed point). Devices pin it; a header or checkpoint not signed by the pinned key is rejected. Devices never hold the private authority key.

### 3.4 Device keys and recovery key

- Device key: each device creates an ECDH P-256 key pair at pairing. The private key stays on the device as a non-extractable key (the plugin keeps it in IndexedDB); a device that loses it pairs again. The public key is registered with Slatio. New vault keys reach devices through key-wrap records (section 4.4), so a removed device gets no wrap for the next epoch.
- Recovery key: 32 random bytes, shown once as 52 upper-case base32 characters in groups of 4 joined by `-` (readers ignore case, spaces and `-`), with the vault id and the authority key fingerprint. It opens the `recovery` key wrap, which also carries the authority private key, so a new Slatio instance can take over if the old one is lost.

### 3.5 Use limits

Each AES-GCM key encrypts at most 2^32 messages. Slatio counts writes per key id from the database and starts an epoch change at 2^31. With random nonces this keeps the collision probability far below 2^-32.

## 4. Documents

Limits: the `n` (16 characters) and `sig` (86 characters) limits are repeated in 4.5 and 4.6.

Plain fields:

| Field | Meaning |
|---|---|
| `_id` | document id, see each type |
| `_rev` | CouchDB revision; transport only, never trusted for ordering |
| `t` | record type |
| `v` | version of this record type: `1`, except the checkpoint (`2`) |
| `kid` | key id used (encrypted types) |
| `n` | AES-GCM nonce, b64u (encrypted types) |
| `ct` | ciphertext with tag, b64u (encrypted types) |

Readers reject a `ct` longer than: 349,548 characters for chunks (base64url of 1 + 262,144 + 16 bytes), 16,777,216 for file records, 4,096 for key wraps, 3,495,616 for checkpoint parts (section 4.6), before decoding it. Readers also reject an `n` longer than 16 characters and a `sig` longer than 86 characters (12 and 64 bytes in b64u), before decoding, in every document type that carries them.

Additional authenticated data for every encrypted document: `AAD = LP("slatio-sync/v1", _id, t, v, kid, extra…)`, where `extra` are the type's other plain fields in the order given for that type. A reader rejects a document whose `_id` prefix and `t` disagree, whose fields are duplicated, or that has a field not listed for its type. One exception: for `cpp` the `_id` in the AAD is the fixed text `cpp:` (section 4.6).

### 4.1 Vault header — `_id: "vault:header"`, `t: "h"`

Plain, signed by the authority key:

```json
{
  "_id": "vault:header", "t": "h", "v": 1,
  "vid": "<b32, 16 bytes>",
  "gen": 7,
  "at": 1763600000000,
  "keys": [ {"kid": "v1", "state": "retiring"}, {"kid": "v2", "state": "active"} ],
  "chunking": "fastcdc-sls1",
  "gc": {"tombstonesBefore": 1755000000000},
  "sig": "<b64u ECDSA over JCS of this object without _id, _rev and sig>"
}
```

The signed object keeps `t` and `v`.

- `gen` grows by 1 on every header change. Clients store the highest `gen` they accepted and reject a lower one (rollback) or a different header with the same `gen` (fork). A client may hold a header `gen` without a digest, such as the floor from the pairing bundle. It then rejects a lower `gen` and accepts a verified header with the same or a higher `gen`. From then on it stores that header's digest and applies the fork rule. A checkpoint is never remembered without a digest.
- `state` is `active` (exactly one key id; new writes use it), `retiring` (readable, being rewritten) or `retired` (no data left; records under it are rejected).
- `keys` entries have exactly the keys `kid` and `state`; key ids are unique. `gc` has exactly the key `tombstonesBefore`. `chunking` must be `fastcdc-sls1`.
- Only Slatio writes the header.

### 4.2 File record — `_id: "f:<fid>"`, `t: "f"`

`fid` is random, chosen when the file is created, and kept for the file's whole life, including renames.

Plaintext: the record as canonical JSON (JCS), then spaces (0x20) up to the next multiple of 256 bytes (none if already a multiple). Readers reject keys not listed below; new fields go into `x`.

| Key | Type | Meaning |
|---|---|---|
| `g` | integer ≥ 1 | record generation: 1 on create, +1 on every write by anyone, including Slatio rewrites |
| `p` | string | path |
| `k` | `"text"` or `"binary"` | text means UTF-8 content clients may merge (Markdown, canvas, base, JSON) |
| `s` | integer | size in bytes; equals the total length of the raw chunks |
| `mt` | integer | modified time |
| `ctm` | integer | created time |
| `h` | b64u | content hash: HMAC(hashKey, the complete file bytes), 32 bytes; the file bytes are the raw chunks of `ch` joined in order |
| `ch` | array of `cid` | chunk ids in order |
| `d` | boolean | `true` for a deleted file (tombstone) |
| `dv` | string | `deviceId` of the writer, or `slatio` |
| `at` | integer | time of this write |
| `x` | object, optional | extension fields; unknown keys are kept on rewrite |

A tombstone has `d: true`, `ch: []`, `s: 0`, `h` of the empty file, and the last known `p`. A live file with `s > 0` has at least one chunk.

Anti-rollback: a client stores the highest `g` it accepted per `fid` and rejects a lower one. A different record with the same `fid` and `g` is a fork. A device raises an integrity alarm; Slatio quarantines that record (section 8.1) and keeps serving the others.

Implausible generations: a `g` far above what a party knows would block the file for good. The constants are `MAX_G_JUMP` = 2^24 and `REPAIR_G_STEP` = 4096. `knownG` for a `fid` is the larger of the accepted `g` and the `g` the checkpoint lists (0 for none). An authentic record with `g` > `knownG` + `MAX_G_JUMP` is implausible: it is not accepted, not signed into a checkpoint and raises no alarm. It is exempt from coverage (section 8.1 step 6). Repair: write the record with `g` = `knownG` + `REPAIR_G_STEP` over the implausible one, taking no field from it. Only a party that has applied the file at a `g` at least as high as the listed `g` and any `g` it has accepted may do this; a party behind the listed version would overwrite newer content. A device repairs when its own write gets a 409, and retries once.

A party's repair floor for a `fid` is the highest `g` any verified checkpoint has listed for that `fid` since the record was held. A later verified checkpoint raises the floor even when it lists no new feed entry for the `fid`. A party below its floor does not repair.

Known limit: a party that accepted a version more than `REPAIR_G_STEP` above the repairer's, and that no checkpoint lists yet, sees the repair as a rollback.

Known limits: a record that was already accepted at a huge `g` before this rule is not repaired. A device without a sync entry that creates or holds a file at that path uses a new `fid`; if the old record is repaired later, the same-path collision handling keeps both files.

### 4.3 Chunk — `_id: "c:<cid>"`, `t: "c"`

- `cid` = b32 of the first 16 bytes of HMAC(idKey, raw chunk bytes).
- Plaintext = one flag byte, then the payload. Flag `0x00`: the raw chunk bytes. Flag `0x01`: the raw chunk bytes compressed with raw DEFLATE (RFC 1951). Writers compress only text chunks and only when the result is smaller. DEFLATE output is not canonical: two implementations may produce different bytes for the same chunk. The chunk id depends only on the raw bytes, and an existing chunk is never rewritten (section 7), so this is safe. Whether v1 writers compress at all depends on the first phone probe (decision 0016). A raw chunk is 1 to 262,144 bytes; readers stop inflating at 262,144 bytes and reject the chunk.
- Ciphertext = AES-GCM(chunkKey, n, plaintext, AAD).
- After decrypting and decompressing, a reader recomputes the HMAC and rejects the chunk if it does not match `cid`. This also catches id collisions and swapped chunks.
- Chunks are immutable and unique per key id and content.

### 4.4 Key wrap — `_id: "kw:<kid>:<recipient>"`, `t: "kw"`

Carries one key to one recipient. `recipient` is `d-<deviceId>` or `recovery` in v1 (v2 may add `m-<memberId>`).

Extra plain fields, in AAD order: `r` (recipient, equal to the id part), `alg`, `epk`.

| Recipient | `alg` | Wrap key | Plaintext |
|---|---|---|---|
| device | `ecdh-p256-hkdf-a256gcm` | HKDF(ikm=ECDH(ephemeral private, device public), salt=vid, info=LP("slatio-sync", "1", "kw", kid, r, epk)) | the 32-byte vault key |
| recovery | `hkdf-a256gcm` | HKDF(ikm=recovery key, salt=vid, info=LP("slatio-sync", "1", "kw", kid, r)); no `epk` in the info | canonical JSON `{"auth": b64u PKCS#8 authority private key, "k": b64u vault key}`, exactly these two keys |

- `epk` is a fresh ephemeral P-256 public key per wrap, uncompressed point, b64u; empty string for recovery.
- Readers reject unknown `alg`, an `r` that differs from the id, and an `epk` that is not a valid point on P-256 (WebCrypto import fails).

### 4.5 Checkpoint — `_id: "vault:checkpoint"`, `t: "cp"`

Plain, signed by the authority key, written by Slatio after changes settle (about 2 seconds after the last record write, and at most once every 2 seconds while writes continue). Format 1.1 writes `v: 2`:

```json
{
  "_id": "vault:checkpoint", "t": "cp", "v": 2,
  "vid": "…", "gen": 1042, "headerGen": 7, "at": 1763600000000,
  "count": 2534,
  "parts": [ "<256 strings: a part id (26 characters, b32) or \"\">" ],
  "sig": "<b64u ECDSA over JCS of this object without _id, _rev and sig>"
}
```

The signed object keeps `t` and `v`. The document has exactly these fields (plus `_rev` from CouchDB).

- The list of all file records lives in 256 part documents (section 4.6). `parts[i]` is the id of the part for bucket `i` (0 to 255), or `""` when the bucket has no entry. The bucket of a file is the first byte of its raw `fid` (the 16 bytes behind the b32 text). Because `fid` is random, buckets fill evenly.
- Every file record has one entry, tombstones included, except the tombstone entries that garbage collection may drop (section 7). `count` is the number of entries in all parts. A reader that holds every part rejects the checkpoint when the sum of the parts' entry counts differs from `count` (section 8.1); the host sees `count` anyway (section 11).
- `parts` has exactly 256 elements. Each element is `""` or a 26-character b32 id. A reader rejects any other checkpoint shape.
- `gen` grows by 1 on every checkpoint write. Clients reject a lower `gen` than the highest one they accepted (rollback), and a different checkpoint with the same `gen` (fork). "Different" is decided as for the header: the b64u SHA-256 of the JCS of the signed object is compared. `headerGen` is the header `gen` at the time of writing.
- The checks that a client runs, and what a failure means, are in section 8.
- Legacy checkpoint: a checkpoint with `v: 1` (format 1.0: fields `vid, gen, headerGen, at, count, root, sig`) is read as legacy by a 1.1 reader. The reader checks its signature and the rollback and fork rules (the `gen` sequence is shared with `v: 2`). It does not run a coverage check, because a legacy checkpoint lists no entries, and it ignores `count` and `root`. The reader never accepts a legacy checkpoint as proof for a record under a `retiring` key id. A 1.1 writer never writes `v: 1`; it replaces a legacy checkpoint with a `v: 2` checkpoint, with `gen` + 1, at its next checkpoint write.
- A client remembers the `v` of the last checkpoint it accepted together with `gen` and the digest. Once it has accepted a `v: 2` checkpoint, it rejects a `v: 1` checkpoint (rollback), whatever its `gen`. A client may also refuse legacy checkpoints outright (library option `requireV2`).
- Known limit: a client with no saved state (first sync, a fresh Slatio instance) trusts the first checkpoint it reads, including a legacy one. The pairing bundle (Phase 4) will carry the latest checkpoint `gen` and `v`, so even a first sync has a floor.
- Incremental pulls do not run the full check on every change; withholding between full checks is a known limit.
- Known limit: at startup a hostile host can withhold any record newer than the latest checkpoint. Such a record was written while Slatio was down, or within the 2-second debounce before a restart. Slatio's next checkpoint then omits it, and devices that hold it see it as "newer, fine".
- Known limit: a legacy v1 checkpoint cannot prove completeness. The one-time upgrade check compares only the number of loaded records with the legacy `count`. Swapping records can hide up to k withheld old records when at least k newer records exist. This affects only vaults created before format 1.1.

### 4.6 Checkpoint part — `_id: "cpp:<id>"`, `t: "cpp"`

An encrypted list of the file entries of one bucket. Plain fields: `t`, `v` (`1`), `kid`, `n`, `ct`. No other plain fields. A part is immutable and is never updated; a changed bucket gets a new part with a new id.

- `<id>` = b32 of the first 16 bytes of SHA-256 over the decoded `ct` bytes (26 characters). The signed `parts` array therefore binds the exact bytes of every part.
- Key: `cpKey` of `kid` (section 3.2). `kid` is the active key id when the part is written.
- AAD = LP("slatio-sync/v1", "cpp:", "cpp", 1, kid, bucket), where `bucket` is the bucket number as decimal text (`"3"`, not `"03"`). The first element is the constant text `cpp:`, not the document `_id`: the id is a hash of `ct`, and `ct` depends on the AAD, so the id cannot be an input. The signed id binds the document instead, and `bucket` in the AAD binds the part to its position in `parts`.
- Plaintext (binary): `0x01` (list version, 1 byte) || bucket (1 byte) || count (u32, big-endian) || `count` entries || zero bytes up to the next multiple of 256 bytes of the whole plaintext (none if already a multiple). The padding is never empty in practice: 6 + 40 × count is never a multiple of 256.
- Entry (40 bytes): `fid` (16 raw bytes) || `g` (u64, big-endian) || `digest` (16 bytes: the first 16 bytes of SHA-256 over the decoded `ct` bytes of the file record).
- Entries are sorted by `fid` bytes, ascending: the raw bytes, not the b32 text. Example: fid A is `06400000000000000000000000000000` (hex, 16 bytes) with b32 text `azaaaaaaaaaaaaaaaaaaaaaaaa`; fid B is `06800000000000000000000000000000` with b32 text `a2aaaaaaaaaaaaaaaaaaaaaaaa`. Both start with byte `0x06`, so both belong in bucket 6. Byte order puts A before B (`0x40` < `0x80`). Text order puts B before A (`2` is 0x32, `z` is 0x7a). The part lists A before B; a part sorted by text is rejected. All entries of one part have a `fid` whose first byte equals the bucket byte. A `fid` appears once.
- `g` in an entry is at least 1 (a file record has `g` >= 1); a reader rejects `g` = 0 and `g` above 2^53 - 1.
- A part has at most 65,536 entries (`count` at most 65,536; a bucket holds about 1/256 of the vault, so this allows about 16.7 million files). The largest plaintext is 6 + 65,536 × 40 = 2,621,446 bytes, padded to 2,621,696 bytes. With the 16-byte tag the `ct` has at most 2,621,712 bytes, which is 3,495,616 characters in b64u (2,621,712 / 3 × 4, with no padding characters). A reader rejects a `ct` longer than 3,495,616 characters before decoding it, treats that part as invalid, and raises an integrity alarm (section 8). A writer that would need a longer `ct` stops and writes no checkpoint.
- A reader rejects a part whose plaintext is not exactly as above: wrong version byte, bucket byte different from the position in `parts`, `count` above 65,536 or equal to 0, an entry with `g` 0 or above 2^53 - 1, a length that is not the next multiple of 256 above 6 + 40 × `count`, a non-zero padding byte, entries not strictly ascending, or an entry in the wrong bucket. A writer writes `""` for an empty bucket and never a part with `count` 0.

### 4.7 Reserved prefixes

`cfg:`, `mem:` and `yl:` are reserved for v2 (settings bundles, members, co-editing logs). Their designs are not part of v1.

`sm:`, `st:` and `sn:` are reserved for the device status channel (STATUS-CHANNEL.md). They are not vault records: a v1 reader skips them whatever their `t` (`docKind` returns `skip`, even for a known type), never counts them as deletions, and they are never part of a checkpoint.

## 5. Versions and unknown data

- The header `v` is the vault format version. A client opens only vaults whose header `v` it supports. Breaking changes raise it and need a converter.
- Each record type has its own `v`. A client skips records of an unknown type, or of a known type with a higher `v`; it never changes or deletes them, and it keeps them when it rewrites the vault. A skipped file record of a higher `v` is exempt from checkpoint coverage (section 8.1 step 6) when it authenticates under an active key; otherwise it gets no exemption.
- A skipped record never counts as a deletion for merge or safety-brake decisions.
- A checkpoint with an unknown `v` is not skipped: it is an integrity alarm (the reader fails it as `unsupported`). The same holds for the header (a newer header `v` refuses the whole vault).
- Known id prefixes and their type: `vault:header` is `h`, `vault:checkpoint` is `cp`, `f:` is `f`, `c:` is `c`, `kw:` is `kw`, `cpp:` is `cpp`. A document of a known type under a different prefix, or under a known prefix with another type, is an error, not something to skip. `cfg:`, `mem:` and `yl:` stay reserved and are skipped.
- Format 1.0 readers know neither `cpp:` nor checkpoint `v: 2`: they skip both and keep them.

## 6. Chunking: `fastcdc-sls1`

Content-defined chunking after FastCDC (Xia et al., 2016) with normalised chunking. The identifier fixes every parameter; a different parameter set needs a new identifier.

- `min` 16,384, `avg` 65,536, `max` 262,144 bytes. `avg` is the normalisation point, not a guaranteed average.
- Gear table: `gear[i]` for i = 0…255 is the first 4 bytes, read as a big-endian unsigned 32-bit integer, of SHA-256 over the UTF-8 string `slatio-sync/fastcdc/gear/<i>` (i in decimal, no padding).
- Masks: `maskS = 0xFFFFC000`, `maskL = 0xFFFC0000`.
- Cut point of the remaining bytes `b` with length `n`: if `n <= min`, return `n`. Let `end = min(n, max)` and `normal = min(avg, end)`. Set `h = 0`. For `i` from `min` to `normal - 1`: `h = ((h << 1) + gear[b[i]]) mod 2^32`; if `(h & maskS) == 0`, return `i + 1`. Then for `i` from `normal` to `end - 1` the same with `maskL`. Return `end`.
- Repeat on the remaining bytes until none are left. An empty file has no chunks.
- The hash state starts at 0 for every chunk.

## 7. Writing rules

1. Upload missing chunks first, then the file record.
2. Create a chunk with `PUT` and no `_rev`. A 409 means it already exists; that is success.
3. Create a file record with `PUT` and no `_rev`, `g = 1`. Update it with `PUT`, the last known `_rev`, and `g` one higher than the last accepted `g`. A 409 means another writer was first: fetch, merge (client behaviour, see ARCHITECTURE.md), and write again. Slatio fetches a record that the latest checkpoint lists at a higher `g` before it writes over it. A write that would land at exactly the listed `g` with other content is a fork: a device raises an integrity alarm, and Slatio quarantines the record.
4. Never write with `new_edits: false`, never create conflict branches, never use CouchDB `DELETE` on file records.
5. Delete: write a tombstone. Rename: write the same record with the new `p`.
6. Encrypt new data only with the `active` key id. During an epoch change Slatio refuses device writes of files and chunks under the old key id with 403. A writer treats that 403 as neither a fork nor an alarm: it reads the header again, takes over the new key (section 9) and writes again, or keeps the change and retries later. A refused read is access loss.
7. Keep `x` fields, reserved prefixes and skipped records unchanged.
8. Two live records with the same path are a conflict for the client to resolve; the format allows them.

Checkpoint writing (only Slatio writes checkpoints and parts):

9. After file records change (debounced as in section 4.5), rebuild only the buckets that changed. Create each new part with `PUT` and no `_rev`; a 409 means it already exists, which is success (the id is a hash of the bytes). Write the checkpoint only after all new parts exist.
10. Then write `vault:checkpoint` with `PUT` and the last known `_rev`, with `gen` one higher than the `gen` of the last checkpoint. A 409 means another writer was first: stop, read again, and run the checks of section 8 before the next attempt.
11. Never sign a checkpoint that drops an entry or lowers a `g` against the previous checkpoint. The only entries that may be dropped are those of tombstones that garbage collection removes (section 10).
12. Delete a part document only when neither the current nor the previous checkpoint lists it.

## 8. Reading rules

- Verify the header signature and `gen` before anything else; then follow `_changes` with `include_docs=true` from the stored sequence.
- Verify every AES-GCM tag and the AAD rules. A record that fails is reported as damaged and skipped, never deleted.
- Reject records under a `retired` key id, and under a `retiring` key id unless the rule below accepts them. The same key-id rule applies to parts, except that a part under a `retiring` key id is accepted, because the signed checkpoint binds its id, and a part under a `retired` or unknown key id is rejected.
- A file is complete only when all its chunks are present and verified and the content hash matches; otherwise retry later.

### 8.1 Checkpoint check

A party runs this check in order. A transient fetch error (network, 5xx, timeout) is retried first and is not an alarm. A device treats a failure as an integrity alarm. For some failures it first waits 5 seconds and runs the whole check once more, writes nothing between the two reads (no deletes and no overwrites, local files or remote documents), and raises the alarm only if the second check also fails. These failures are: a header or checkpoint signature that does not verify, a header or checkpoint rollback, a missing header or checkpoint, a damaged or missing part, a count difference and a coverage gap. The second read is held to every mark the first read verified. If the second read cannot finish, the device alarms with the first failure, or reports a refused login. All other failures alarm at once, among them a fork (the same `gen` with a different digest), a `v: 1` checkpoint after a `v: 2` one, a record rollback or record fork, a refused login and a local storage error. Slatio's reaction is set out in the Slatio paragraphs below: transient faults degrade health, a record-level fault is quarantined, and a trust-root contradiction is re-read once before it alarms.

1. Read `vault:checkpoint`. Check its shape and verify the signature with the pinned authority key. A legacy `v: 1` checkpoint stops here after step 2 (section 4.5).
2. Rollback and fork: compare with the highest `gen` this party accepted before. A lower `gen` fails. The same `gen` with a different digest (b64u SHA-256 of the JCS of the signed object) fails. Store `gen`, digest and `v` after the whole check passes (steps 1 to 6); a `v: 1` checkpoint after a `v: 2` one fails (section 4.5).
3. Fetch every part whose id is not in the local part cache (one `_all_docs` request with `include_docs=true` for first sync; later only changed ids). A part that is still missing after a re-fetch fails (see the alarm rule below).
4. For each fetched part: check the `ct` size limit, then recompute the id from the decoded `ct` bytes (section 4.6); a different id fails (this catches swapped and tampered `ct`). Decrypt with the AAD of section 4.6 and `bucket` = the index in `parts`, then check the plaintext rules of section 4.6. Cache the verified part by id.
5. Count (the library calls steps 3 to 5 `verifyParts`): the sum of the entry counts of all parts (section 4.6; an empty bucket counts 0) equals the checkpoint `count`. A difference fails.
6. Coverage (the library's `checkCoverage`, which takes the entries that `verifyParts` returned): for every entry (`fid`, `g`, `digest`) of every part, the party must hold a local file record that it has accepted, with the same `fid` and `g'` >= `g`. When `g'` = `g`, the `digest` of that record's `ct` must equal the entry digest. A missing record, a lower `g'` or a different digest fails for that record. A device treats it as an integrity alarm. Slatio treats a missing record or a lower `g'` as replication lag for a grace window of 10 minutes: it serves its local copy, fetches the record by id, and quarantines the record only if it still lags when the window ends. A different digest at the same `g`, or a damaged record, is quarantined at once. A local record that has no entry is fine: it is newer than the checkpoint. A listed record whose current copy is a newer record version (section 5) is exempt, with no alarm, when the client authenticates that copy: the AEAD tag must verify under the vault key for its `kid`, with its own `v` in the AAD. The client cannot read its `g`, so it does not compare `g` or the digest for it. A newer-version copy that fails authentication, or a missing copy, fails as above. Authentication needs no plaintext layout, so a host cannot exempt a record by serving junk with a high `v`. The exemption needs an active key: a record under a retiring or retired key, or under an unknown key id, gets none (section 8.2 rules). A marker lasts only while the current copy is an authentic newer version; any later read of the document re-judges it. Accepted residual: a host that keeps serving an authentic older newer-version copy of a fid keeps that fid exempt for as long as it serves it. The client cannot detect this, because it cannot read `g` in a newer version. There is no time cap. Older devices still never apply that content. A listed record whose current copy is authentic but implausible (section 4.2) is exempt in the same way, under an active key only.

Any error while checking a part (including a missing key or a malformed document), or a part still missing after re-fetching, fails the check; a transient fetch error is retried. The reason names no path and no content.

For a device, an integrity alarm means: the device makes no deletes and no overwrites (local files or remote documents) until the check passes again or the owner restores from a backup. A record that is damaged or skipped (section 5) is not an accepted record for step 6.

Implausible records (section 4.2): while Slatio still holds the last accepted copy in memory, it keeps serving that copy and holds back only the implausible record. After a restart it has none, so the note reads as absent until a device repairs it or an admin deletes it. Slatio does not reuse that record for a write to the path it claims, since the path comes only from refused content; such a write makes a new record. The held record is repaired by a device that has the note, or deleted by an admin; if both happen, the same-path collision handling keeps both files. A copy accepted after the last checkpoint is still listed in the next one, although the database copy is now implausible, so a listed `g` and digest may no longer exist in the database. Devices exempt that entry through the implausible marker (section 4.2).

Slatio's reaction to a trust-root contradiction: a header or checkpoint signature that does not verify, a checkpoint rollback or fork, or a saved mark ahead of the database is re-read once. If the contradiction stands, Slatio stops serving the vault, signing anything and overwriting signed state, until the owner runs the accept action (`acceptCurrentState`). Slatio then checks every record again.

**Record quarantine (Slatio).** A record quarantined under step 6 (a different digest at the same `g`, a damaged record, or a lag that outlasts the grace window) is not alarmed. Slatio refuses to read, write or delete it, leaves it out of listings, and keeps the previous signed entry for it in every checkpoint it signs. It never drops an entry or lowers a `g`. Other files keep being served and written. Slatio releases the record when a version arrives with a higher `g`, or with the same `g` and the listed digest.

When the check runs:
- Devices: at first sync and at every full reconcile (section 10).
- Slatio: at startup, before it serves or signs anything. Slatio uses the records it reads from the database as its local records.

Slatio's high-water mark: the highest checkpoint `gen` and its digest that Slatio has read or written. Slatio saves it durably on its own server, never in the database, after every successful checkpoint `PUT` and every checkpoint read. At startup the mark is the "highest `gen` seen" of step 2. Known limit: after a crash between a checkpoint `PUT` and the save, a rollback to exactly the previous checkpoint goes unnoticed. A Slatio instance with no saved mark has nothing to compare with and accepts the checkpoint it reads. A mark that cannot be read is not absent. A missing or damaged mark is rebuilt from the current checkpoint once that checkpoint verifies against the pinned authority key; the rebuilt mark trusts it as a fresh Slatio does. An unreadable mark (I/O error) is not rebuilt: Slatio serves but signs no checkpoint and saves no mark until it can read the mark, then compares; a mark ahead of the database is a trust-root contradiction. Known limit: a rollback served during that window is caught only when the mark becomes readable.

- Known limit: at startup a hostile host can withhold any record newer than the latest checkpoint. Such a record was written while Slatio was down, or within the 2-second debounce before a restart. Slatio's next checkpoint then omits it, and devices that hold it see it as "newer, fine".
- Known limit: a legacy v1 checkpoint cannot prove completeness. The one-time upgrade check compares only the number of loaded records with the legacy `count`. Swapping records can hide up to k withheld old records when at least k newer records exist. This affects only vaults created before format 1.1.
- Known limit: a hostile host can serve an older genuine version of a listed record, or hide it, for up to the replication-lag grace window (10 minutes). Slatio never signs the older entry as newer; the lag shows in its status, and the record is quarantined when the window ends.

### 8.2 Records under a retiring key id

A record under a `retiring` key id is accepted when the client already accepted that exact document, or when the latest checkpoint whose parts passed their own checks (steps 3 to 5, `verifyParts`) lists the record; step 6 is not required for this proof, because the record is not yet accepted locally: after decrypting it, its `fid`, its `g` (equal, not higher) and the digest of its `ct` equal an entry. Otherwise the client waits for the next checkpoint check. Slatio builds checkpoints only from records under a `retiring` key id that existed when the epoch changed; a newer write under that key id is left out and reported. A removed device that still knows the old key therefore cannot add data that clients accept.

## 9. Epoch change (rewrite)

A held implausible record (section 4.2) must not stall the rewrite. Slatio replaces it with its last accepted copy under the new key at `knownG` + `REPAIR_G_STEP`; if it has no copy, it removes nothing and reports it. Devices give it no coverage exemption under a retiring key.

Run by Slatio, resumable:

1. Create the new vault key, write key wraps for each remaining device and for recovery, and refuse further device writes under the old key id.
2. Commit the header: the new key id `active`, the old one `retiring`, `gen + 1`. Then write a checkpoint.
3. Rewrite: for each live record under an old key id, re-encrypt its chunks under the new key id (new chunk ids), then write the record with `g + 1`.
4. Write a checkpoint that rebuilds every non-empty part under the new active key id.
5. When no record and no part uses an old key id, mark it `retired` in a new header, then write a checkpoint for that header.
6. Then delete its key wraps and chunks, and compact the database.

A device that sees a header with a key id it does not hold reads its own key wrap and unwraps it. A key wrap is not signed, so a device accepts a new `active` key only from a signed checkpoint whose `headerGen` equals the current header `gen`, and only after a checkpoint part under that key id, listed by it, decrypts with it. Slatio therefore writes a checkpoint after every header change of a key change, also for an empty vault. A checkpoint that lists no parts (an empty vault) needs no decryptable part, but only on a device that holds no synced records; a device that holds some waits. This protection assumes that the removed device cannot read Slatio's own data folder, where the authority key and the vault keys are kept. A `retiring` key needs none either: it is never used to write, and records under it must be listed in the checkpoint. Until the active key is accepted the device sends and applies nothing and keeps local edits. A device with no private key or no wrap for the active key stops, keeps its files and asks to be paired again.

## 10. Garbage collection

Garbage collection never drops a checkpoint entry or purges a record because an implausible record (section 4.2) says `d: true` with an old date.

Run by Slatio. Chunks referenced by no record, and tombstones older than 90 days, are removed with CouchDB `_purge`; the header field `gc.tombstonesBefore` records the cut-off. A chunk is purged only after it has stayed unreferenced for a grace window, and Slatio reads the references again just before the purge, because a device writes chunks before the record that names them and reuses a chunk that already exists. While `gc.tombstonesBefore` is above 0, a device fetches by id, in every pull after the checkpoint check, each file it tracks or holds as a live record that the checkpoint does not list. Only a `not_found` answer means purged: a deleted stub or an error changes nothing. An unchanged local note then moves to the trash (the safety brake counts it), an edited one is kept and sent as a new note, and the device forgets the old record. A device needs no last-sync time for this.

The checkpoint entry of a file may be dropped only when its record is a tombstone (`d: true`) whose `at` is lower than `gc.tombstonesBefore` of the current header. Slatio writes that header first, then a checkpoint without those entries, and only then purges the records. No other entry is ever dropped.

## 11. What the database host can see and do

| Can see | Cannot see |
|---|---|
| number of file records and chunks; ciphertext sizes (records padded to 256 bytes, chunks up to 256 KiB plus compression) | file and folder names, contents |
| when documents change and which change together | which files are equal, except that shared chunks are stored once |
| key ids, key-wrap recipients (device ids), checkpoint counts | keys |
| the 256 checkpoint part documents and their sizes; a part's size shows roughly how many files its bucket holds (the total count is already visible) | file ids, versions and digests in the parts |

| Can do | Clients notice |
|---|---|
| change or swap a record or chunk | yes, at once (tag, AAD, chunk HMAC) |
| serve an older record or header | yes, at once for anything the device saw before (`g`, `gen`); otherwise at the next checkpoint check |
| hide records, or show devices different sets | at the next checkpoint check |
| keep one device on an old signed copy (freeze) | no alarm: a known limit. The plugin only warns when the device's own accepted writes stay out of signed checkpoints for 15 minutes (`checkpoint.own-write-unlisted`) |
| delete everything | yes, but encryption cannot prevent it; restore from backup |

## 12. Test vectors

The format library ships JSON test vectors with fixed keys, vault id and nonces:

1. Subkeys for `v1` and `v2`, all five purposes.
2. Gear table SHA-256 checksum; cut points for: empty input, 1 byte, `min - 1`, `min`, `min + 1`, `max`, `max + 1`, 1 MiB of zero bytes, and 3 MB pseudo-random (xorshift32, seed 1: for each byte, x ^= x << 13; x ^= x >> 17; x ^= x << 5 on 32 bits, then output x & 0xff).
3. One raw and one compressed chunk: id, plaintext, AAD bytes, ciphertext. Implementations reproduce the raw chunk byte for byte; the compressed chunk is checked by decrypting and inflating it, because DEFLATE output differs between implementations.
4. A text record, a binary record and a tombstone: plaintext with padding, AAD bytes, ciphertext.
5. A device key wrap and a recovery key wrap.
6. A signed header.
7. A format 1.1 checkpoint (below).
8. Negative cases: wrong AAD, swapped `ct` between two ids, unknown field, `r` mismatch, invalid `epk`, lower `g`, lower header `gen`, bad signature, chunk HMAC mismatch, retired key id, record type with `v: 2` (skipped, not deleted). Checkpoint negatives, each of which must fail with an integrity alarm for a device unless stated (for Slatio, a missing or lower-`g` record is replication lag and a same-`g` different-digest record is quarantined at once, as in section 8.1; the other failures are re-read once and then alarm): a missing entry; a lower `g`; the same `g` with a different digest; an entry in the wrong bucket; unsorted `fid`s; a duplicate `fid`; a part `ct` that is tampered or swapped with another part's (id mismatch); a checkpoint `gen` rollback; a checkpoint fork (same `gen`, different digest); a legacy `v: 1` checkpoint, which a 1.1 reader accepts as legacy (signature and rollback checks only) and never as proof for a retiring-key record; a part `ct` over the size limit (3,495,616 characters); a valid part with other entries served under the signed id of the old part (replay: id mismatch); strict plaintext failures (wrong version byte, bucket byte different from the position with a correct AAD, `count` 0, `count` 65,537, wrong length, non-zero padding, `g` above 2^53, `g` 0); a part under a retired key id; a part under an unknown key id; a part `n` of 17 characters; a checkpoint with `v: 3` (unsupported, an alarm); a legacy checkpoint after a `v: 2` one, with equal and with higher `gen` (rollback); a legacy checkpoint with `requireV2`; a checkpoint `sig` of 87 characters. Each negative in `vectors/v1.1.json` names the code and a reason text that the test asserts.

Checkpoint vector (format 1.1). Inputs: the vault id and the key `v1` are the `inputs` of the vector file (vault id `44dugrp7ss5fplyk7xskr7sfgu`); the authority key is the one of the vector file, public key (b64u raw point) `BJhXZKkvli_yC6d6V8aHbdV3NzYwNCj_l8mxQTg9MxPwwEO8XDhd6Rn14mmAjk6G4EkK60PTKh2ekMYUc6Eh1XY`. The `checkpoint` subkey of `v1` is `lp0EzRbCVP0bLdECgY94hz6axPMs8HOzv2DrcM_nQ_E` (b64u). Five entries, over buckets 3, 127 and 200; the other 253 buckets are empty. Each `fid` is one byte of bucket followed by 15 bytes of xorshift32 output (the generator of item 2) with seed 101, 102, 103, 104 and 105; each `digest` is the first 16 bytes of SHA-256 over the UTF-8 text `slatio-sync/test/digest/<fid as b32>`.

| fid (b32) | fid (hex) | bucket | g | digest (hex) |
|---|---|---|---|---|
| `amb66mjwkhvjgn4hodgsqzyaue` | `0303ef313651ea93378770cd286700a1` | 3 | 1 | `5e14356a97e61731146de1a754058033` |
| `anqoy5t7tim5am4ih7gcfzekni` | `0360ec767f9a19d033883fcc22e48a6a` | 3 | 3 | `ac1a513800f32d0d4c5504cff9e1a93d` |
| `p5a63mzqjpe4vannjmdrk3ret4` | `7f41edb3304bc9ca81ad4b07156e249f` | 127 | 2 | `c018dcdbb793d43cc175a709c943e42b` |
| `p6xofwiphbiyyapqurnh4auid4` | `7faee2d90f38518c01f0a45a7e02881f` | 127 | 4294967296 | `169a606171262eaafcf88be7123894cd` |
| `zch6ghca5gaznm6v2ciutcbg5i` | `c88fe31c40e98196b3d5d091498826ea` | 200 | 7 | `2b51d6d9a33f3b60694707874cdb453b` |

The entry with `g` = 4294967296 tests the 8-byte `g`. Parts (nonce = 12 bytes of xorshift32 with seed 2000 + bucket; all plaintexts are padded with zero bytes to 256 bytes, shown here without the padding; AAD in hex; `ct` has 272 bytes = 363 characters):

- Bucket 3, part id `cwmv4mlpyve5lsvpfszritdte4`, `n` = `bvOScFcn5oH92LdU`, entries (sorted): `amb66mjwkhvjgn4hodgsqzyaue`, `anqoy5t7tim5am4ih7gcfzekni`.
  - plaintext (86 bytes before padding, hex): `0103000000020303ef313651ea93378770cd286700a100000000000000015e14356a97e61731146de1a7540580330360ec767f9a19d033883fcc22e48a6a0000000000000003ac1a513800f32d0d4c5504cff9e1a93d`
  - AAD (hex): `000e736c6174696f2d73796e632f763100046370703a000363707000013100027631000133`
  - `ct` (b64u): `Vyso8nVIdC6aG6Y3DjW9U_wcD4R4OISt2V1NfPgvroMiNVbkE7lZUFfLH84bu6NtR-2c0FAwFYgONK_rXdZ7WOJtY5ImoHHXxx7mwouEUIGdx-zoj1U8iIxMJm_3RrjI5OpLiVtpzXXdrUK9KggEHj7KsSeIt5-DPxEpYndIQvOTwCjdwqCWCFsIMvORrnOSLdHTzCnajlWQWZ-FA9jrdIfCNjZVzBdL0FG0Ju-Urfyqcwb4-Wn9J7r2wikbtBfPXZWLRn8YnTrxBC32RcsF7q2JLGVeBZPp6PUSCTGIKw5QE4EWYukBpG2fLkH2yHKb2-dfaoBIyGC5bTknROc9d7Zou41fmOXgu0nLPE3IZ80`
- Bucket 127, part id `cjuyuxu2vc56jzqyad7p5vridu`, `n` = `q8sL3_lJjvhjGQl5`, entries (sorted): `p5a63mzqjpe4vannjmdrk3ret4`, `p6xofwiphbiyyapqurnh4auid4`.
  - plaintext (86 bytes before padding, hex): `017f000000027f41edb3304bc9ca81ad4b07156e249f0000000000000002c018dcdbb793d43cc175a709c943e42b7faee2d90f38518c01f0a45a7e02881f0000000100000000169a606171262eaafcf88be7123894cd`
  - AAD (hex): `000e736c6174696f2d73796e632f763100046370703a0003637070000131000276310003313237`
  - `ct` (b64u): `hkSsOnHNQuIh7wkL9RECUl765MdC3EaD1DgFhUagv7jNlcAS8jTdsqfFF1d58dGOLqRo6SMRVoRX0hxN-pHk1PZLDb4gKIF_qQqFCHcVaYrYIzYJLaTzW2TLX2skDvN1BixRKMEWqlJTUhJ9k4omTg3MGp1OtGTE1FA319SAtq0cMsOQjQKUp4WSPq70oL-bEXL_FJf2o5NQIHSqIzCHsMGrqo3628djbqSCPXvVGbQ3iG_PUMkM_kzojVkE7qvBfG48WyqOGdGPRS7vmjbWbrWIRT83uG2qtKQMlKSjKZk6IgY924jRtv1b8ON63Tk9u-bXNNQaYuc28XpH4mnV3BiTo_ehYNHo_QgGYTKaQIs`
- Bucket 200, part id `gvqso2bdlbks7kyncyk5rzuqxa`, `n` = `MUt0G0m8V_P31eLm`, entries (sorted): `zch6ghca5gaznm6v2ciutcbg5i`.
  - plaintext (46 bytes before padding, hex): `01c800000001c88fe31c40e98196b3d5d091498826ea00000000000000072b51d6d9a33f3b60694707874cdb453b`
  - AAD (hex): `000e736c6174696f2d73796e632f763100046370703a0003637070000131000276310003323030`
  - `ct` (b64u): `Qh3ljZZm09cXZ0PvPLC0ooepbGp8ieUXbPkWiyYgh8jdE3U8msEuBdE6D2zPH7qvHA-_CB1S9RyT2z4Zx8EN4e54mX_2e2YKVMFhreBzT8eE60nqzNtcTkZcLfCffVvUTVBYaYgo7acL-RSyo6FZGzF1jQKdBloKbAJX5hODiEj_xvq4DhRGFNMpVpLzAJSp9GLV7M7pq_OdzXeq_QOPNZOcX-HANAMkbRM2016V_g3aYbuQJgdOXMHQb71zEBcYZoru56SZ-k9BLXyKSLHPLH5NPe561nqf8JuPiJyYLAJiRi2UlIhYW3Qo2fYWHKKLL2B97qRORzleEENAofacaOPSiYIhPLq9BUZJHXS5JUw`

The signed checkpoint has `gen` 1043, `headerGen` 7, `at` 1763600010000, `count` 5, and `parts` with the three ids above at indexes 3, 127 and 200 and `""` at the other 253 indexes. The signed bytes (JCS of the object without `_id`, `_rev` and `sig`, UTF-8) are:

```
{"at":1763600010000,"count":5,"gen":1043,"headerGen":7,"parts":["","","","cwmv4mlpyve5lsvpfszritdte4","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","cjuyuxu2vc56jzqyad7p5vridu","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","gvqso2bdlbks7kyncyk5rzuqxa","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","","",""],"t":"cp","v":2,"vid":"44dugrp7ss5fplyk7xskr7sfgu"}
```

Its digest for the fork rule is `ia9jnAc1e3tUJGVNxSzTdMHI6i73HENLjFE2jhn1dcM`. The signature `sig` (b64u, 64 bytes) below verifies with the authority public key; ECDSA signatures are random, so implementations verify it and do not compare it:

```
-XdfrYNOvN2sDGlzfptHtzSu5Z3oia86_DgfDY4GMuHgJcyTF3jKdwoFB3t9OX3GlWAPsnctzDUq4pLDeTKMJw
```

Both the plugin and Slatio run these vectors in CI.

## 13. Open points

- CompressionStream on iPhone (first phone run, start of Phase 6) decides whether writers compress.
- Chunk padding to fixed buckets to hide exact sizes: not in v1.
- A transport mapping for S3 and peer-to-peer (V2-2) will map `g` to their compare-and-swap; `_rev` stays a CouchDB detail.

## Review log

- 2026-11-20, outside review (Codex, high effort) of draft 0.1. Applied: signed header with `gen` and pinned authority key; per-record generation `g`; signed checkpoint with a root over all records; plain statement of rotation and withholding limits; full chunk envelope and chunk HMAC check; separate subkeys per purpose and a key use limit; length-prefixed AAD covering all plain fields; canonical HKDF info and identifier grammar; complete key-wrap envelope with point validation; fixed chunking parameters per identifier and boundary vectors; `kid` instead of an epoch number so folder keys fit later (sharing still needs a data rewrite, stated in 3.1); attachment transport removed from v1; per-type versions and skip rules. Narrowed the claim about content equality (shared chunks are visible). Dropped the v2 record designs from v1 (prefixes stay reserved).
- 2026-11-20, Phase 1 build (1.0). An independent Python verifier written from this text alone found unclear points, now stated: HKDF salt is the raw vault id bytes; LP takes text; b32 sort order; the xorshift definition; the recovery key text format; no `epk` in recovery HKDF info; the signed body keeps `t` and `v`; `s` and `h` are over the chunks. Added: path rules, canonical record plaintext with minimal padding, checkpoint root and fork rules, the retiring-key rule, and `ct` size limits checked before decoding. An outside code review (Codex) and a security audit (cso) of the library found no format defect; their code findings are fixed. Running the vectors in Obsidian showed that DEFLATE output differs between implementations, so compressed chunks are checked by decrypting them.
- 2026-11-20, format 1.1 (decision 0019). Applied the finding "after a restart Slatio cannot detect an old or incomplete copy and could sign it" (finding 3 of the Phase 2 review) and removed the false alarms of the 1.0 root check, which fired whenever a device was ahead of the checkpoint. The checkpoint now carries an encrypted list of every file's `fid`, `g` and record digest in 256 signed parts (new `cpp` document and `checkpoint` subkey), devices check coverage instead of a root, and Slatio keeps a durable high-water mark. Removed: the root fingerprint, the `count` and root match rule, and the retiring-key rule based on a full match. Legacy `v: 1` checkpoints are read for the upgrade only.
- 2026-11-20, format 1.1 review (Opus). M1: the part check (`verifyParts`, steps 3 to 5) is split from coverage (`checkCoverage`, step 6), and the retiring-key proof comes from `verifyParts` only. M2: a checkpoint with an unknown `v` is never skipped, it is an alarm. M3: the writer takes the previous parts only as verified data and checks their ids. M4: a `v: 1` checkpoint after a `v: 2` one is a rollback, option `requireV2`, first-sync limit stated. L1: every part error is an `integrity` error with a content-free reason. L2: a part under a retired or unknown key id is rejected. L3: the previous `kid` is required. L4: the writer rejects the same `g` with another digest (fork). L5: JSDoc and `listedInCheckpoint` takes the `verifyParts` result. L6: `n` at most 16 and `sig` at most 86 characters. L7: `g` at least 1 in part entries.
- 2026-11-21, self-healing on the Slatio side (decision 0020). Format unchanged: no version bump, no change to the vectors. A device keeps the strict rule: an integrity alarm stops deletes and overwrites until resolved. Slatio's reaction is split: transient read faults are retried and degrade health; a record that is absent or older than the checkpoint lists is replication lag, served from the local copy and fetched by id, quarantined only after a 10-minute grace window; a same-`g` different-digest or damaged record is quarantined at once; a trust-root contradiction is re-read once, then stops Slatio from signing or overwriting signed state until the owner accept action runs. Sections 7, 8.1 and 12 and the known limits are updated to match.
- 2026-11-27, device re-read once before alarm (decision 0021). Format unchanged: no version bump, no change to the vectors.
- 2026-12-03, coverage exemption for newer record versions (Alex decision). A listed file record whose current copy has a higher record `v` is exempt from coverage when its AEAD tag verifies under the vault key with its own `v` in the AAD and its key is active; it is skipped without an integrity alarm, as before. Missing, damaged or unauthenticated copies still fail. Format version and vectors unchanged.
