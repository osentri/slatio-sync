# Compatibility

This page states what Slatio Sync 0.1.1 works with. Each fact names the file it comes from. A fact that has not been checked is marked "not verified".

## Obsidian

- Minimum version: 1.13.0 (`minAppVersion` in `manifest.json`; the 0.1.1 entry in `versions.json` maps to 1.13.0, older entries keep 1.11.4).
- Why: the plugin stores its device identity in Obsidian's per-vault local storage, which needs Obsidian 1.8.7 or later (`plugin/src/device-store.ts`; pairing refuses with a notice below that, `plugin/src/pair-ui.ts`). It keeps secrets in Obsidian secret storage (`app.secretStorage`, `plugin/src/main.ts`). The build depends on the `obsidian` typings `^1.11.4` (`plugin/package.json`). The settings screen uses Obsidian's settings definitions, which need 1.13.0.
- Newest Obsidian version tested: not verified (no record in the repository).
- The plugin makes its network requests with Obsidian's `requestUrl`. It uses no Node.js or Electron API at runtime.

## Platforms

| Platform | Status | Source |
|---|---|---|
| macOS | Tested | `docs/decisions/0017-mac-and-iphone-only.md` |
| iPhone | Tested | same |
| iPad | Not verified | `docs/user/limits.md` |
| Windows, Linux | Not verified | `docs/user/limits.md` |
| Android | Android is expected to work but has not been tested yet. | `docs/user/limits.md` |

`isDesktopOnly` is `false` (`manifest.json`), so Obsidian loads the plugin on mobile. That alone does not mean a platform is tested.

Size limits per file: 50 MB on mobile, 200 MB on desktop (`plugin/src/main.ts`). Larger files are skipped in both directions.

## CouchDB

- The plugin talks to CouchDB over HTTP with a per-device login. It reads changes with `GET _changes?feed=longpoll` (`plugin/src/couch.ts`).
- CouchDB version: 3.x is the documented target. The plugin does not check the server version. The exact 3.x releases tested: not verified here.
- The database address must use https. Only localhost, 127.0.0.1 and [::1] may use http (`plugin/README.md`).

## Slatio server

- The plugin syncs only with the Slatio server that issued its pairing link. It has no setting for a minimum server version and does not read the server's version.
- The signed status marker has `latestPlugin` and `minPlugin` fields (`packages/sync-format/src/status.ts`). The plugin source does not read them (no use in `plugin/src`), so the plugin never stops syncing because of its own version. Slatio can send an "update available" notice and a "plugin too old" notice, which the plugin only displays (`plugin/src/notices.ts`).
- Pairing: Slatio Sync 0.1.1 expects pairing link `v: 1` and pairing bundle `v: 2` (`packages/sync-format/src/pairing.ts`). A bundle with another version is refused with "update the plugin or the server".
- Pairing protocol 2 (unreleased): the plugin pairs only with protocol 2. Minimum Slatio server: Slatio server 0.0.154 or newer (the release that adds `POST /sync/pair/reveal`). An older server answers the claim with 400 `bad_request`, and the plugin shows "This Slatio server is too old for this plugin. Update Slatio, then try again." Already paired devices keep syncing with any server version.
- Which Slatio server release matches plugin 0.1.1: not verified here (the server is a separate repository). Use matching releases until the server publishes a matrix.

## Format versions

The format library is `packages/sync-format` (`FORMAT_VERSION = 1`, `src/index.ts`). The specification is `docs/FORMAT.md`.

| Document | Version | Rule in the library |
|---|---|---|
| Vault header | `v: 1` | Any other value is refused as unsupported (`signed.ts`). |
| File, chunk, key wrap, status, notice, marker records | `v: 1` | A record with `v` above 1 is kept and skipped, not applied (`documents.ts`). |
| Checkpoint | `v: 2` written; `v: 1` read as legacy | Once a `v: 2` checkpoint was seen, a `v: 1` one is a rollback and raises an integrity alarm. An unknown version is an alarm (`signed.ts`). |
| Pairing link | `v: 1` | `pairing.ts` |
| Pairing protocol | `pv: 2` sent; a claim reply without `pv: 2` is refused | `plugin/src/pair-client.ts`; protocol 1 stays in the library (`commit: null`) |
| Pairing bundle | `v: 2` | Other versions are refused (`pairing.ts`). |

Test vectors are in `packages/sync-format/vectors`: `v1.json`, `v1.1.json`, `header-floor-v1.json`, `status-v1.json`. The pairing vectors (bundle v2, pairing protocols 1 and 2) are kept in the private source repository and are not part of this copy.

## Self-hosted LiveSync

Slatio Sync replaces the Self-hosted LiveSync plugin and uses its own storage format. It does not read or write LiveSync's format. Compatibility with LiveSync plugin versions or settings: not applicable to this plugin. The server's LiveSync backend is described in the server documentation, not here.

## Upgrading

- Update the plugin on every device of a shared vault folder before you pair another device (`plugin/README.md`).
- Per-file sync state lives in IndexedDB database `slatio-sync-device`. State written by plugin 0.8.0 and earlier is moved once to the new key at the first load of a paired install (`plugin/README.md`).
- Back up the vault before upgrading; see [Back up and restore](user/backup-restore.md).
