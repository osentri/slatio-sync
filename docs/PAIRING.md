# Pairing protocol (link version 1, bundle version 2, pairing protocol 2)

Status: Pairing protocol 2 (commit, then reveal; finding G1) is implemented in the format library (its vectors are kept in the private source repository) and the plugin; it needs Slatio server 0.0.154 or newer (the release that adds `POST /sync/pair/reveal`). The plugin speaks only protocol 2. Protocol 1 (no commitment) stays in the library and on the server for older plugins until it is removed. Bundle version 2 adds the vault binding id `ovid` (section 3.1). The format library implements version 2 (its vectors are kept in the private source repository). The Slatio server and the plugin still need slices 2 and 3 for the binding. Version 1 of the bundle was implemented in the format library, the Slatio server (branch slatio-sync/pairing) and the plugin; live proof on a real vault pending.

Pairing connects one device (the Obsidian plugin) to one Slatio vault without typing keys. Each Slatio vault is bound to one Obsidian vault by a binding id (section 3.1). The owner presses "Pair a device" in Slatio, opens a link on the device, reads the 6-digit code shown on the device, types it into Slatio next to the device and presses Allow. The device then holds the vault keys, the authority public key, its own CouchDB login and a starting point for the integrity check. Decisions behind this: [0004](decisions/0004-per-device-couchdb-logins.md) (one CouchDB login per device), [0010](decisions/0010-plugin-name-and-pairing-wording.md) (wording), the Mac-first device testing decision (this replaces the manual developer settings). Overview: [ARCHITECTURE.md](ARCHITECTURE.md#pairing).

## 1. Goals and non-goals

Goals:

- No key material is typed or pasted by the owner.
- A leaked link alone gives an attacker nothing: the owner must type the code shown on the device and press Allow.
- The vault keys cross the network only inside a sealed bundle that only the pairing device can open.
- Removing a device in Slatio cuts its access to the database at once.

Non-goals (version 1):

- The key epoch change itself (FORMAT.md section 9). Pairing only registers the long-term device key it needs.
- Pairing without a reachable Slatio server. Recovery uses the Recovery Kit (decision 0007).
- Pairing two devices directly (no Slatio in between).

## 2. Parties and trust

| Party | Role |
|---|---|
| Owner | Signed in to Slatio. Presses "Pair a device" and Allow. Holds the device in hand to read the code and type it in Slatio. |
| Slatio server | Trusted side. Creates sessions, holds vault keys and the CouchDB admin credential, creates the device login. Reached over HTTPS only (plain HTTP only for `localhost` development). |
| Device (plugin) | Untrusted until the owner allows it. Proves nothing about itself except that it holds the link token. |
| CouchDB | Holds only ciphertext (format 1.1). Not part of the pairing exchange. |

The link token is a bearer secret for claiming one session. It is not an account credential and cannot read the database.

## 3. The link

```
obsidian://slatio-sync?v=1&u=<slatio base URL, percent-encoded>&t=<token>
```

- `v`: protocol version, `1`. A plugin that does not know the version refuses and tells the user to update.
- `u`: base URL of the Slatio server, `https://` only (except `http://localhost` and `http://127.0.0.1` for development). It must not contain credentials, a query or a fragment.
- `t`: 32 random bytes, base64url, 43 characters, from a cryptographically secure generator. Slatio stores only `SHA-256(t)` (hash lookup, compared in constant time).

The same text can be pasted into the plugin's "Pair with Slatio" field. Slatio also shows it as a QR code (when available) for the phone camera.

Device behaviour before any network call (a link is untrusted input, it may come from an attacker):

1. Parse strictly. Any unknown parameter, a wrong `t` length or a bad `u` is refused.
2. Show a confirmation naming the Slatio host (for example "Pair this vault with slatio.example.com?") and what will happen. Nothing is sent until the user confirms.
3. If this vault already has a pairing, refuse and tell the user to remove the existing pairing first. A link never replaces a working connection silently.

## 3.1 Vault binding

Purpose: one Obsidian vault per Slatio vault. Each device has its own local copy of an Obsidian vault, so Slatio cannot tell "the same vault on another device" from "a different vault" by name or content. Without a binding, pairing a different non-empty Obsidian vault into an existing Slatio vault would silently merge two vaults. The binding prevents such accidents. It is not an authenticator: the owner's Allow still gates every pairing, and knowing the `ovid` gives nothing.

- `ovid` is 16 random bytes in base32: 26 lowercase characters, the same form as the device and vault ids. The device never creates an `ovid`. Slatio assigns it at the first Allow and the bundle carries it; the device stores what the bundle carries and keeps it until the owner forgets it. A vault that was never paired has none.
- The plugin stores `ovid` in the plugin data (`data.json`). It is not a secret. Plugin data that a file sync carries to other devices carries the binding too: benign for the same vault; a COPIED vault folder copies its binding. Forget clears the binding only when no paired device is listed in the plugin data. Otherwise the binding is kept and the plugin says so. A copy of a vault folder also copies that list; to pair the copy with a different Slatio vault, delete `data.json` in the copy's plugin folder and restart Obsidian first (device identity and trust state are kept outside the vault folder; see plugin/README.md).
- The plugin log records `pair.binding` with state `assigned` (the device had no `ovid` and stored the bundle's) or `kept` (the device already had the same `ovid`).
- Slatio keeps one `ovid` per Slatio vault, in the device registry, with no secrets. `ovname` is stored for display only.

| Slatio vault | Device claim | Result |
|---|---|---|
| Unbound | with or without `ovid` | The first Allow binds the vault to the claim's `ovid`, or to a new `ovid` that Slatio generates when the claim has none. The bundle carries the bound `ovid`. |
| Bound | no `ovid` | Allowed. The device stores the bound `ovid` (a new device of the same vault). |
| Bound | same `ovid` | Allowed. |
| Bound | different `ovid` | Refused at claim with HTTP 409 `{ "error": "binding_mismatch" }`. The session is not consumed (section 4.2, step 2b). |

- Remove pairing keeps the `ovid` on the device, so pairing the same vault again works.
- A binding that an Allow creates is rolled back only when Slatio confirms that the login cleanup of section 6 succeeded. If the cleanup is not confirmed, the binding stays. No other path deletes a binding.
- No binding is ever deleted automatically. Two owner actions exist, both explicit:
  - "Release binding" in Slatio clears the binding of a Slatio vault, for moving a vault on purpose to another Obsidian vault.
  - "Forget…" under Settings, Advanced, Vault binding clears the device's `ovid` when no paired device is listed in the plugin data. Otherwise it says that the binding was kept. The claim carries the folder's binding, so a different vault is refused at the claim (`binding_mismatch`) and no device record or login is created.
- Slatio's Devices page shows the Slatio vault name and, next to it, the bound Obsidian vault name (`ovname`).
- Messages: section 8 (device side, `binding_mismatch`).

## 4. Messages

All requests and responses are JSON over HTTPS. Slatio base path: `/sync/pair`. All binary values are base64url without padding. Public keys are 65-byte uncompressed P-256 points.

### 4.1 Session creation (owner, in Slatio)

The authenticated owner UI creates a session for one vault. Slatio generates `t` and an internal session id `sid` (16 random bytes), stores `{sid, vault, SHA-256(t), created, expires: created + 10 min, state: open}` and returns the link. Open sessions per vault are capped at 5.

### 4.2 Claim and reveal (device to Slatio)

Pairing protocol 2 has four messages. The device commits to its key before Slatio makes its own, and reveals the key only after Slatio's key is fixed.

| # | Message | Body |
|---|---|---|
| 1 | `POST /sync/pair/claim` | `{ "pv": 2, "t": "<token>", "c": "<commitment, section 4.3>", "name": "<device name>", "platform": "<macos\|ios\|other>", "lpk": "<optional long-term device public key>", "ovid": "<optional vault binding id of this device, section 3.1>", "ovname": "<optional display name of the Obsidian vault>" }`. No `dpk`, no `nd`. |
| 2 | 200 | `{ "pv": 2, "sid": "<sid>", "spk": "<Slatio ephemeral public key>", "exp": "<ISO time>" }`. Slatio makes `spk` after `c` arrived. |
| 3 | `POST /sync/pair/reveal` | `{ "t": "<token>", "sid": "<sid>", "dpk": "<device ephemeral public key>", "nd": "<device nonce>" }`. Sent once, only after message 2 is fully checked. |
| 4 | 204 | No body. The device shows the code only now. The request appears in Slatio only now. |

The device generates a fresh ephemeral P-256 key pair and 32 random bytes `nd` for each attempt, and keeps them in memory. It checks message 2 before it sends message 3: `pv` is 2, `sid` is 16 canonical base64url bytes, `spk` is a 65-byte point on the curve, and `exp` is a UTC time in the future and not later than now + 11 minutes. A malformed message 2 ends the attempt: no reveal, no code. The device ignores any body of the reveal reply.

The device never sends claim or reveal a second time by itself. Each retry would give a party in the middle another try (section 9). After any failure the user starts again with a new link.

Protocol 1 (older plugins): message 1 carries `dpk` and no `pv`, `c` or `nd`, and the reply has no `pv`. There is no reveal. Slatio routes by `pv`: `pv: 2` needs a string `c` and no `dpk`; no `pv` needs `dpk` and no `c`. Anything else is 400 `bad_request` and the session is not consumed. The plugin has no protocol 1 path and no setting for one.

Each pairing HTTP call has a 20-second timeout. Polling starts at 2 seconds and backs off to at most 10 seconds after rate-limit responses, resetting after a successful poll. The device rejects an expiry later than now + 11 minutes.

Slatio:

1. Looks up the session by `SHA-256(t)`. Unknown, expired, already claimed or cancelled: the same generic error `pair_unavailable` for all four (no oracle).
2. Checks that `c` is 32 canonical bytes (protocol 1: validates `dpk` as a P-256 point on the curve). Sanitizes `name`: at most 64 characters, control and bidirectional-override characters removed, shown only as plain text.
   2a. If `ovid` is present, checks that it is a valid binding id (26 lowercase base32 characters, section 5). A malformed `ovid` is refused with HTTP 400 `bad_request`; the session is not consumed. `ovname` is sanitized like `name` (at most 64 characters) and is for display only; it is never used for matching. The device sends `ovname` only when it is non-empty after sanitizing (control, bidi and zero-width characters removed, at most 64 characters).
   2b. If the Slatio vault is bound (section 3.1) and `ovid` is present and different from the bound `ovid`, Slatio refuses with HTTP 409 `{ "error": "binding_mismatch" }`. This check runs before step 3: the session is not consumed, stays open, and can still be claimed.
3. Atomically marks the session committed (single use; two parallel claims: exactly one wins), generates its own ephemeral key pair `spk`, stores `c`, `name`, `platform`, `lpk`, `ovid` and `ovname` on the session, with the strings exactly as received.
4. Returns message 2.
5. On reveal: requires a committed session that has not expired and the matching token hash. One reveal wins. Slatio recomputes `c` from the revealed `dpk` and `nd` and the stored claim strings, compares in constant time, and validates `dpk` as a point on the curve. Any failure cancels the session and answers 404 `pair_unavailable`. On success the session is claimed and Slatio answers 204.

`lpk` is the public half of the device's long-term ECDH P-256 key. The plugin creates it at each pairing and keeps the private half, non-extractable, in IndexedDB. Slatio stores `lpk` in the device registry and wraps later vault keys to it. It carries no trust: a device accepts a wrapped key only with the proof in FORMAT.md section 9.

### 4.3 Shared secrets and the comparison code

Both sides compute `Z = ECDH(own private, other public)` (32 bytes) and then, with HKDF-SHA-256:

`lp32(x, ...)` is each value with a 4-byte big-endian length prefix, concatenated. Binary values are raw bytes; strings are UTF-8 exactly as sent in message 1 (before Slatio sanitizes them); an absent field has length 0.

```
c     = SHA-256("slatio-sync pair v2 commit" || lp32(t[32], dpk[65], nd[32], name, platform, lpk, ovid, ovname))
salt  = SHA-256(the 32 raw token bytes, not the base64url text)
ctx   = lp32(sid[16], dpk[65], spk[65], c[32])
kSeal = HKDF(Z, salt, "slatio-sync pair v2 seal"   || ctx, 32 bytes)
kAuth = HKDF(Z, salt, "slatio-sync pair v2 auth"   || ctx, 32 bytes)
kCode = HKDF(Z, salt, "slatio-sync pair v2 code"   || ctx, 8 bytes)
code  = (big-endian integer of kCode) mod 1,000,000, zero-padded to 6 digits, shown as "123 456"
```

`lpk` enters `c` as its base64url text. Protocol 1 uses `ctx = lp32(sid, dpk, spk)` and the labels `"slatio-sync pair v1 seal"`, `"... auth"`, `"... code"`. In the format library, `pairSecrets` takes a required `commit`: 32 bytes for protocol 2, `null` for protocol 1; anything else throws.

The code is bound to both public keys, the session, the token and the commitment. The commitment binds the device key, the nonce, the token and all claim metadata, so a changed name or `ovid` fails at reveal. A party in the middle must fix the key it gives the device while it holds only `c`, and must fix its own key at Slatio before Slatio makes `spk`. Section 9 has the bound.

The device shows the code and the text "In Slatio, type this code next to this device and press Allow." Slatio lists the pending device with its name and platform, an input for the code, and Allow and Deny. The owner types the code from the device into that input. Slatio does not show the code.

### 4.4 Decision (owner, in Slatio)

- Deny: the session ends, state `denied`. The device sees `denied` on its next poll and deletes its ephemeral key.
- Allow (owner must be signed in; body `{code}` with the six digits typed from the device): Slatio first compares the typed code with the device code in constant time. A wrong code answers 409 `code_mismatch` and the request stays open; no device record or login is created. A missing code answers 400. Section 7 has no limit on wrong codes at Allow: only the signed-in owner can try, and the request expires with the session. Then Slatio
  1. creates the device record `{deviceId, vault, name, platform, lpk, createdAt}`; `deviceId` is 16 random bytes in base32,
  2. creates a CouchDB login for the device (section 6),
  3. builds the bundle (section 5), seals it with `kSeal` and stores the ciphertext on the session, state `allowed`.

  If the Slatio vault is unbound, Allow binds it first (section 3.1), so the bundle carries the bound `ovid`.

Allow is refused if the session has expired or the device has not claimed it. Under protocol 2 a session is claimed only after a successful reveal; a committed session is not shown in Slatio and cannot be allowed. Allow succeeds at most once per session; an Allow that fails before the bundle is stored (CouchDB error, rolled back per section 6) leaves the session claimed and may be retried until expiry.

### 4.5 Result (device polls Slatio)

`GET /sync/pair/result?sid=<sid>` with header `Authorization: Pair <base64url HMAC-SHA-256(kAuth, "result" || sid)>`. Only the claimer can compute the proof (`kAuth` from section 4.3, so under protocol 2 the `ctx` includes `c`). Slatio compares in constant time. A session that is committed but not revealed has no `kAuth` and answers 404. The device polls every 2 seconds while the code is on screen, until `exp`.

Responses: `{ "state": "pending" }`, `{ "state": "denied" }`, `{ "state": "expired" }`, or `{ "state": "allowed", "n": "<12-byte nonce>", "ct": "<ciphertext>" }`.

Seal: AES-256-GCM, key `kSeal`, random 12-byte nonce `n`, AAD = `"slatio-sync pair v1 bundle" || ctx`, with `ctx` from section 4.3. The label is the same in both protocols; `ctx` and `kSeal` separate them. The plaintext is the bundle JSON (section 5). The device opens it, validates it, stores everything, then calls `POST /sync/pair/ack` with `{ "sid": "<sid>", "proof": "<HMAC-SHA-256(kAuth, "ack" || sid)>" }`. After a valid ack, or at `exp` (whichever comes first), Slatio deletes the ciphertext and the ephemeral keys. If the device never acks (network loss), the owner can remove the device and pair again.

## 5. The bundle

Plaintext JSON, UTF-8, no unknown fields allowed by the reader:

```
{
  "v": 2,
  "vid": "<vault id, as in the format header>",
  "ovid": "<vault binding id, section 3.1>",
  "vaultName": "<display name, untrusted text>",
  "authorityPublic": "<65-byte public key, base64url>",
  "keys": { "<kid>": "<32-byte vault key, base64url>", ... },
  "activeKid": "<kid>",
  "couch": { "url": "<CouchDB URL the device can reach>", "db": "<database>", "user": "<login>", "password": "<random secret>" },
  "deviceId": "<deviceId>",
  "floor": { "headerGen": <int>, "checkpointGen": <int>, "checkpointDigest": "<base64url>", "checkpointV": <1|2> }
}
```

- `keys` holds every key a reader needs under the key rules of FORMAT.md 8.2: the active key and any retiring key. Retired keys are never sent.
- `authorityPublic` is pinned by the device (FORMAT.md section 3.4). The device checks that it is a valid 65-byte point.
- `v` must be 2. Version 1 bundles (no `ovid`) are refused as an unknown version (section 8). The link stays `v=1`: only the bundle changes.
- `ovid` is the bound vault binding id (section 3.1). The device stores it with its non-secret settings, so it survives Remove pairing.
- `deviceId` is the id the server assigned to this device (section 4.4). The device stores it and uses it as the record device field `dv`. The device name is display only and never goes into a record.
- Reader limits: the reader parses with a standard JSON parser (duplicate keys: last wins, accepted because Slatio is the authenticated sender); every field is format-checked (`vid` 26 lowercase base32 characters decoding to 16 bytes, `ovid` 26 lowercase base32 characters decoding to 16 bytes, `deviceId` 26 lowercase base32 characters decoding to 16 bytes, `couch.url` HTTPS or localhost HTTP without credentials, `checkpointDigest` 32-byte base64url, `vaultName` at most 128 characters without control or bidirectional characters, authority key a valid curve point).
- `floor` is the latest header `gen` and the latest checkpoint `gen`, digest and version that Slatio itself has verified at the time of Allow. The device saves it as its remembered state before the first sync, so even the first checkpoint it reads must not be older or different at the same `gen` (this closes the first-sync limit in FORMAT.md section 8.1). If the database is not yet checkpointed, `floor` is `null`.
- The device writes secrets in this order: vault keys, authority public key, then CouchDB password, all into Obsidian secret storage under the vault id from the bundle (not the vault id in the current settings, which is still empty or the old one). It then seeds the remembered integrity floor and saves non-secret settings (including `ovid`). If any write fails, it clears secrets written by this attempt as best-effort rollback. Of the bundle, only the binding (`ovid`) goes into a file that Obsidian Sync or any other sync could carry (`data.json`). The login name, database, URL and device ID go to device-local storage, and the secrets to secret storage.
- The bundle is the only place the vault key leaves Slatio. It never appears in the link, in a log or in an error message.

## 6. Per-device CouchDB login

On Allow, Slatio uses its CouchDB admin credential, for these two operations only:

1. Create the `_users` document `org.couchdb.user:<login>` with a random password (32 random bytes, base64url) and an empty `roles` list. `<login>` is derived from the vault and device ids (`dev-<first 12 characters of vault id>-<deviceId>`), never from the device name.
2. Add `<login>` to the `members.names` list of the vault database `_security`. The login is not a member of any other database and has no admin role.

If step 2 fails after step 1, Slatio deletes the user it created and fails the Allow; the session stays claimed and the owner can Allow again. Revoke is the reverse: remove from `members.names`, delete the `_users` document, mark the device removed. Devices use HTTP Basic authentication on every request (no cookie session), so removal takes effect on the next request.

## 7. Abuse controls

| Control | Value |
|---|---|
| Session lifetime | 10 minutes from creation, hard. Allow after expiry is refused. |
| Claim | Once per session. Generic error for unknown, expired, used and cancelled. |
| Rate limit, claim | 10 requests per minute per client IP; after 20 failed claims in an hour, 10 minute block (HTTP 429). |
| Reveal | Once per session. Its own limit of 10 requests per minute per client IP; failed reveals count toward the same block as failed claims (HTTP 429). A failed reveal cancels the session. |
| Retries | The device sends claim and reveal once each and never retries them by itself. |
| Rate limit, result poll | 60 per minute per session. |
| Open sessions | 5 per vault. |
| Allow | Needs the signed-in owner and the code typed from the device (wrong code: 409 `code_mismatch`; missing: 400). No bulk Allow. |
| Logs | Activity log records `pair_created`, `pair_claimed`, `pair_allowed`, `pair_denied`, `device_removed`, `pair_bound`, `pair_adopted`, `binding_released`, `pair_rollback_failed` and `device_remove_warning`. Each entry holds the event name, the vault id, the time, success or error, and a text `<event>: <outcome>` cut to 64 characters (a warning outcome keeps the start of its message). It records no device name, platform, device id, IP address or expiry. Never the token, `dpk` or ciphertext. |
| Token handling | Only `SHA-256(t)` is stored. The token is shown to the owner once. |

Pending sessions live in server memory; a server restart cancels open pairings. Behind a reverse proxy, the claim rate limit uses the proxy address as its key. Device CouchDB login names are `dev-<12 hex of vault id>-<26 char device id>`.

## 8. Failure cases

### Device-side failure reasons

| Reason | Message shown to the user |
|---|---|
| `unavailable` | This link is no longer valid. Create a new one in Slatio. |
| `denied` | Slatio did not allow this device. |
| `expired` | The pairing request expired. Start again. |
| `refused` | No message; pairing is cancelled. |
| `aborted` | No message; pairing is cancelled. |
| `already_paired` | This vault is already paired. Remove the pairing first. |
| `binding_mismatch` | This Obsidian vault is paired with another Slatio vault, or this Slatio vault belongs to another Obsidian vault. |
| `link_invalid` | This is not a valid Slatio pairing link. |
| `bundle_invalid` | Pairing failed. Nothing was saved. |
| `storage_failed` | Pairing failed. Nothing was saved. |
| `key_refused` | Keys for this vault are already stored in this app. The pairing dialog offers "Replace the stored keys" (off by default). |
| `rate_limited` | Too many attempts. Try again in a few minutes. |
| `network` | Could not reach Slatio. |
| `server_outdated` | This Slatio server is too old for this plugin. Update Slatio, then try again. |

| Case | What happens |
|---|---|
| Link opened after 10 minutes, or used twice | `pair_unavailable`. The plugin says the link is no longer valid and to create a new one in Slatio. If the owner never used it, tell the owner: someone else may have. |
| Owner presses Deny | Device shows "Slatio did not allow this device" and clears the pairing state. |
| Codes differ on the two screens | Owner presses Deny. The device must not store anything. |
| Bundle fails to open (wrong AAD, tag, unknown field, bad key length, invalid point) | The device stores nothing, shows a generic failure and does not ack. |
| Bundle `v` not 2 | The device stores nothing and shows `unsupported bundle version: update the plugin or the server`. |
| Bundle `ovid` missing or malformed | The device stores nothing and shows `Pairing failed. Nothing was saved.` |
| Allow refused with `binding_mismatch` (the Slatio vault became bound to another `ovid` after the claim) | The session stays claimed and the device keeps waiting until it expires. The owner denies the request in Slatio. Nothing is stored. |
| Claim refused with `binding_mismatch` (bound Slatio vault, different `ovid`) | The device shows the `binding_mismatch` message and stores nothing. The session is not consumed. Nothing is stored. The same link can still be claimed from the bound Obsidian vault until it expires. |
| Network lost after Allow | The device can poll again until `exp`; if the window passes, the owner removes the device and pairs again. |
| Slatio cannot reach CouchDB on Allow | Allow fails with a plain message; the session stays open until `exp`. |
| Device already paired | Section 3 rule 3: refuse until the existing pairing is removed. |
| Plain HTTP link to a non-local host | Refused. |
| Claim answered 400 `bad_request`, or 200 without `pv: 2` (a server without protocol 2, or `pv` removed in transit) | `server_outdated`. Nothing was revealed and no code is shown. The link is not consumed by a 400. |
| Reveal refused or lost (404, 429, other status, no answer, abort) | `unavailable`, `rate_limited`, `network` or `aborted`. No code is shown and nothing is stored. The link is used up, as a lost claim reply uses it up; create a new link. |

Merge warning (plugin only, before the claim): a never-paired Obsidian vault (no `ovid`) with more than three notes shows a confirmation with the note count. It says both sets are merged into one vault if the Slatio vault already holds notes, and its button reads `Pair and merge`. Nothing is sent to Slatio until the owner confirms on the device. The threshold is `MERGE_WARNING_MIN_NOTES` in `plugin/src/pair-ui.ts`.

Replace stored keys (plugin only, before the claim): when this device does not own the folder and keys are already stored in this app for its vault, the same confirmation shows a toggle, off by default: "Replace the stored keys", with a warning that another folder on this device that uses this vault will stop working. Turning it on arms the one-time override for the folder's vault only, so it applies only when the bundle names that vault. Leaving it off keeps the refusal, shown whole: "Keys for this vault are already stored in this app. Pair again and turn on Replace the stored keys in this dialog." The same override is also under Settings, Slatio Sync, Advanced, on the "Stored keys" row, button "Replace…". That row shows only when this device is unpaired and a password is stored for the folder's vault.

### Known limits

- If this Obsidian folder's data was wiped but the app still holds the vault's keys (the folder has no vault id), the dialog offers no toggle and the Advanced button is missing too. Remove the stored keys through Obsidian, or restore the folder.

## 9. Threat notes

- **Stolen link before use.** The thief can claim first. The real device then gets `pair_unavailable`. The thief's device name and platform appear in Slatio. The owner cannot type a code they do not have from their own device, so Allow cannot succeed; the owner presses Deny. The owner presses Deny for any unexpected request.
- **Malicious link aimed at a user.** An attacker could point `u` at their own server to feed a vault with attacker data. This is why the device names the host and asks, and why a link never replaces an existing pairing.
- **Network attacker.** TLS protects the exchange. Even without TLS integrity, the code binds both public keys and the commitment, so a substituted key shows a different code, and the sealed bundle cannot be opened without the right shared secret. Offline work gains the attacker nothing (finding G1, fixed by protocol 2): if it claims at Slatio first, it must answer the device while it holds only `c`, and the device's code depends on the unseen `dpk` and `nd`; if it answers the device first, it must fix its own key at Slatio before Slatio makes `spk`; changing its opening after seeing `spk` needs a SHA-256 collision.
- **Weak code.** 6 digits give a one-in-a-million chance per attempt. Each attempt at Slatio uses up one link the owner created, and each attempt at the device needs a new confirmation by the user. With `a` links and `b` device attempts the chance is at most `a * b * 10^-6`. This bound needs the device never to retry claim or reveal by itself (section 7). The code is not a secret; it proves that the person allowing the device holds it, because Slatio does not show it.
- **Older plugins (protocol 1).** A plugin that speaks only protocol 1 sends `dpk` in the claim, so a party in the middle can search session ids until the codes match (about 10^6 tries, seconds of work). Removing protocol 1 from the server does not protect such a plugin, because the attacker can speak protocol 1 to it; only updating the plugin does. Until then, pair an older plugin only over a network you trust. A party in the middle that speaks protocol 2 to a new plugin and protocol 1 to Slatio still has only the 10^-6 chance.
- **Known limit: the device does not learn whether Slatio accepted the code.** A party in the middle can skip Slatio, answer `allowed` and seal its own bundle for the device. The device then stores it and would sync this vault's notes to the attacker's database. A commitment cannot stop this. The code protects Slatio's keys and Slatio's Allow; it does not protect the device from a fake server. The device's host confirmation (section 3) and TLS are the defences. A check where the device asks Slatio whether it accepted this code before it opens the bundle is planned, not available yet.
- **Server compromise.** A compromised Slatio server can hand out any key. This is inside the existing trust model: Slatio holds the keys. Devices still verify the signed header and checkpoint against the pinned authority key after pairing.
- **Revoked device keeps its keys.** Removing a device stops access to the database and starts a key epoch change, which protects only data written afterwards. It does not take back the keys the device holds or anything it already copied, including old ciphertext in database history or backups. The Devices page must say so next to the remove action.
- **Binding id is not secret.** `ovid` is not a key and not a credential. A leaked link plus a fresh device still needs the owner's Allow with the typed code. The binding only refuses a different Obsidian vault; a 409 `binding_mismatch` reveals that a vault is bound, never the `ovid` itself.
- **Admin credential.** Slatio's CouchDB admin credential is used only for the two operations in section 6. It is never sent to a device.

## 10. Test requirements (slice 4.2 and later)

- Vault binding, format library (slice 1): bundle v2 positive vector with `ovid`; negative vectors for a v1 bundle, a bundle without `ovid`, an uppercase `ovid` and a 25-character `ovid`; `newOvid` and `isOvid` round trip. The vector generator, kept in the private source repository, writes the bundle v2 vector deterministically (two runs are byte-identical).
- Vault binding, server (slice 2): an unbound vault binds on the first Allow to the claim's `ovid` or to a generated one; a bound vault adopts for a claim without `ovid`; a different `ovid` gets 409 `binding_mismatch` and the session stays open and claimable; a malformed `ovid` gets 400; Release binding clears the binding.
- Vault binding, plugin (slice 3): the device never creates `ovid`: it stores the bundle's and keeps it across Remove pairing; the claim carries `ovid` and `ovname` (`ovname` only when non-empty after sanitizing); a v1 bundle is refused; Forget vault binding clears `ovid`; the `binding_mismatch` message is shown; the merge warning appears for a never-paired vault with more than three notes.

- Test vectors (kept in the private source repository, not in this copy): fixed key pairs and token produce a fixed `Z`, `kSeal`, `kAuth`, `kCode`, code, sealed bundle and proof. The independent Python verifier reproduces them. The bundle v2 vector uses protocol 1 and stays byte-identical. The protocol 2 vector adds two claims (minimal, and full with non-ASCII text) with their commitment preimage and `c`, the protocol 2 `ctx`, keys, code, sealed bundle and proofs, and eight wrong openings (one per committed field) that must give another `c`. `pairSecrets` without an explicit `commit` throws.
- Pairing protocol 2, plugin (`plugin/test/pair-client.test.ts`, `pair-proofs.test.ts`, `pair-ui-flow.test.ts`): the claim has `pv: 2` and `c` and no `dpk` or `nd`; one claim and one reveal per attempt, also on errors; no reveal and no code after a malformed message 2; the code only after 204; a reveal reply body is ignored; claim 400 `bad_request` and a 200 without `pv: 2` give `server_outdated` with no reveal and no code.
- G1 regression (`plugin/test/pair-proofs.test.ts`): a man in the middle claims at Slatio first, then searches session ids with everything it holds. With the code cut to mod 100 and 300 runs, protocol 1 matches every run (the search works) and protocol 2 matches fewer than 20 (chance is 3). One full pairing through such a party: the owner types the device code, Slatio answers `code_mismatch`, and the device stores nothing.
- Negative vectors: wrong `ctx`, swapped `dpk` and `spk`, tampered `ct`, wrong AAD, short key, invalid point, unknown bundle field, unknown `v`, bundle with a retired key, proof with the wrong session.
- Server tests (fake CouchDB): single-use claim race, expiry on the boundary, rate limits, cap on open sessions, Allow without claim, Allow twice, deny, ack removes ciphertext, partial failure rollback in section 6, revoke.
- Plugin tests: strict link parser (unknown parameter, bad length, HTTP host, credentials in `u`), confirmation before claim, refusal when already paired, secrets only in secret storage.
- End-to-end test: in-process pairing service, plugin runtime and fake CouchDB: pair, sync one note, revoke, next request gets 401 and the plugin shows a clear state.

## 11. Open points for the owner

1. Device name: the device proposes its name (for example "Alex's MacBook, macOS"). The owner can rename it in Slatio at Allow. OK?
2. Session lifetime 10 minutes and 5 open sessions per vault. OK?
3. Where `lpk` goes: stored only, unused until Phase 4b. OK?
4. Binding at Allow: if the Slatio vault becomes bound between claim and Allow (another device allowed first), should Allow refuse with the same 409 and keep the session claimed? Recommended default: yes, the same refusal as at claim.

## 12. Device name rename

Slatio and the device share one name per device. You can rename the device in either place.

1. Device side: in the plugin settings, type a name in **Device name** and select **Apply**. The plugin cleans it as Slatio does for a rename: control, format, separator and invisible characters removed, whitespace collapsed, trimmed. An empty name, or one longer than 64 characters after cleaning, is refused with a message in the settings field; nothing is cut and nothing is sent. Slatio refuses the same names with 400. The name is kept as a pending rename and sent now, or at the next sync if Slatio cannot be reached.
2. Slatio side: the owner renames the device in Slatio. Slatio stamps the change with its own time.
3. Conflict rule: each name carries `nameAt`, a time in milliseconds. The newest `at` wins. A device rename is accepted only when its `at` is newer than the stored `nameAt`. Otherwise Slatio answers 409 `stale_rename` with its current name and `nameAt`, and the device adopts them.
4. After a successful send, the device reads the name from Slatio at most every 5 minutes. A newer `nameAt` from Slatio is adopted, unless a pending rename exists.
5. A device with no active record (404 `pair_unavailable`) keeps its local name and stops sending. Unpairing clears `nameAt` and the pending rename.

Routes (device, authenticated with the device's CouchDB login and password over HTTPS; plain HTTP only for a loopback test server):

- `PUT /sync/device/:vaultId/:deviceId/name` with body `{"name": string, "at": integer}`. 204 applied; 409 `stale_rename`; 400 `bad_request`; 401 `unauthorized`; 404 `pair_unavailable`; 413 when the body is over 8 kB; 429 `rate_limited`.
- `GET /sync/device/:vaultId/:deviceId/name` returns 200 `{"name", "nameAt"}`.

The password is never logged. The rename does not change the sync format: no record, status or notice carries the name.

Open: Slatio checks the device login with CouchDB (`POST /_session`); the server side is tracked in the Slatio repository.
