# Changelog

Version scheme (decided 2026-12-09): everything before the first release is 0.0.N, and the first release will be 0.1.0. Releases before that date were relabelled 0.Y.Z -> 0.0.(10*Y+Z), so 0.8.3 is now 0.0.83 and 0.1.0 is now 0.0.10. Dates and contents are unchanged. Git tags were relabelled the same way. An install that reports an old number (for example 0.8.3) compares higher than 0.0.83 in semver tools such as BRAT; reinstall it by hand.

## v0.3.0 - 2027-01-01

### Added

- Phones and tablets show the sync state as a button in the header of each open note.
- The panel lists items that Obsidian does not list, such as files copied in Finder, under "Not synced". The plugin checks after start, before "Rescan vault now" and every 10 minutes, and asks Obsidian to pick them up.
- The state reads "Syncing" with a count while your other devices are still uploading.

### Changed

- The status reads "Offline" when the server cannot be reached, and "Syncing" shows the number of files left.
- While files wait, the device status is written every 30 seconds.
- "Sync now" stays available while only another device is uploading.
- The sync panel has one close button, Obsidian's own.
- The status chip reads "Checking…" and the sync panel "Loading…" until the first check ends. The Messages heading stays when there are no messages.
- After you press Pair, the dialog stays open with a disabled "Connecting…" button. An expired code offers "Start again".
- Pairing link errors say "pairing code". Settings buttons name what they change, and "Pair with Slatio" has no ellipsis.
- The stopped status line includes the reason. The phone sheet has 28 px top corners.
- A note that this device never synced and that differs from the server's note at the same path: the server's version keeps the name and the local one becomes the conflict copy, whatever the file dates say. This covers the first pairing of a folder that already has notes.
- Deletes and renames that arrive through sync always move the old file to the vault's `.trash` folder, whatever Obsidian's "Deleted files" setting says.

### Fixed

- On phones the sync panel sits at the bottom edge instead of floating above it.
- The device status reaches other devices about 5 seconds after the first change of a large upload, instead of up to 30 seconds later.
- A stuck file with unchanged content no longer writes the device status every 30 seconds.
- A sync check that started before an unpair or re-pair no longer lists its paths in the new pairing.
- "Synced" no longer shows while another device still has files to send.
- A file that is held back during "Restore from Slatio" stays marked as being restored until it is applied.
- A rename on the server that changes only letter case renames the file here; it is no longer trashed.
- One change that cannot be applied no longer makes every later pull read the feed again; it is kept by id and retried.
- An edit to a note whose server version is over the device size limit is sent as a conflict copy.
- A new note cut short when the app was killed gets its full text back under its own name.
- A note renamed while the plugin was off and edited elsewhere stays one note.
- A synced delete also removes a file that Obsidian has not indexed yet.
- A rename still waiting to be sent no longer renames another note that a pull has written at the old name in the meantime.

## v0.2.0 - 2026-12-28

### Added

- A paired device takes over a new vault key after another device is removed. It accepts the key only once a signed checkpoint proves it.
- Pairing creates a long-term device key. Devices paired with an earlier version have none: after a key change they ask you to pair again. Your files are kept.

### Changed

- A refused write is not an error by itself: the plugin reads the header again and keeps the change until it can send it.
- A record rewritten under a new key with the same content does not count toward the safety brake.

## v0.1.2 - 2026-12-28

### Fixed

- Moved a test-only helper to clear a directory warning; no change to the plugin.

## v0.1.1 - 2026-12-28

### Changed

- Needs Obsidian 1.13.0 or later.
- Settings use Obsidian's settings definitions, so settings search finds them. Advanced is its own page.

### Fixed

- A path inside a hidden top-level folder is refused, so a renamed Obsidian settings folder is never synced.
- Community directory review findings: typed server replies, no disabled lint rules, no `!important` styles.

## 0.1.0 - 2026-12-27

### Added

- Community directory preparation: root `package.json` with `build` and `lint`, Obsidian's ESLint rules, a release workflow and `docs/RELEASING.md`.

### Changed

- `npm run build` writes `main.js` to the repository root, and `styles.css` moved there.
- The network self-test reports the platform and Obsidian version in place of the browser user agent.
- Notes whose delete record the server has purged are now detected: unchanged copies go to the trash (with the large-change check), edited copies are sent as new notes.
- Install docs: steps to install and update from Community plugins. They apply once Slatio Sync is listed there.
- The status icons and the pairing code use the higher-contrast colours when your system asks for more contrast.
- Pairing protocol 2 (finding G1): the claim carries a commitment to the device key and a nonce, and the device reveals them in a second request (`POST /sync/pair/reveal`) after Slatio's key is fixed. The code is shown only after the reveal is accepted. The device never retries claim or reveal by itself. A man in the middle can no longer search for a matching code. The plugin needs Slatio server 0.0.154 or newer (the release that adds `POST /sync/pair/reveal`); an older server gets the new message "This Slatio server is too old for this plugin. Update Slatio, then try again." (`server_outdated`). Already paired devices are not affected.
- Format library: `pairCommit` and `pairContext` are exported; `pairSecrets` needs an explicit `commit` (32 bytes, or `null` for protocol 1). New pairing protocol 2 vectors (kept in the private source repository); the bundle v2 vectors are unchanged.

### Fixed

- A record with an implausibly high generation number, written by a hostile paired device, is no longer accepted and no longer blocks the file for good: the next edit, delete or rename from an up-to-date device repairs it.
- Sync engine: a record whose fetch or local write fails transiently is held and retried, not raised as an alarm. Chunks are fetched 16 at a time and only chunks the server does not hold are sent. Records are saved before the state save that advances the pull sequence. A pull that finds local bytes equal to the record adopts it.
- Renames: a remote edit merges into a local rename that is not sent yet, a local edit merges into a remote case-only rename, an unsent local note moves aside when a remote rename takes its name, and a moved file merges at its new name. The restore-safeguard delete is queued under the renamed path.
- Queue: the timer is re-armed when it fires before the item is due; push pulls no longer release held changes and a skipped scan is retried.
- Log: vault paths are kept out of the log above debug level.
- Pairing: the path of the Slatio address is kept; a bundle floor with generation 0 is refused; the status location is saved on an unpaired device; after Forget the claim carries the folder's binding so a different vault is refused, and Forget says when the binding was kept; a restart waits for the old sync runtime and unload ends a pairing in progress.
- Command names no longer repeat the plugin name, and the settings heading follows the community plugin guidelines. The version message names the real minimum, 1.11.4.

### Known limits

- Plugins before pairing protocol 2 stay exposed to a man in the middle while they pair, until they are updated.
- The device does not learn whether Slatio accepted its code: a fake server can hand it a bundle of its own. A check is planned (docs/PAIRING.md section 9).

## v0.1.0 - 2026-12-20

### Changed

- First release. No plugin behaviour changes from 0.0.88: this release sets the version to 0.1.0, with the Apache-2.0 licence and `manifest.json` and `versions.json` at the repository root for the Obsidian community store.

## v0.0.88 - 2026-12-20

### Added

- The manifest has a description and an author URL, as the Obsidian community plugin directory requires.

### Changed

- The README states the Slatio server and account requirement, the hosts the plugin contacts, and that it sends no telemetry. The project has an Apache-2.0 LICENSE and a NOTICE.

## v0.0.87 - 2026-12-12

### Changed

- The Sync panel has a Close button and a plain Open settings link.
- The pairing copy and the merge warning match the mock.
- The pairing code shows in 40 px mono.
- The Safety brake list has a toggle, shows 5 sample paths and "and N more", and uses lowercase counts.
- The settings tab shows a "Not paired" badge, and Log level options follow the mock order.
- The pairing screen has a help line for the pairing link.
- Chips use the pill look.

## v0.0.86 - 2026-12-10

### Changed

- A pull no longer downloads a file body when the file on disk already has the same content hash as the server record. A different or missing file is still downloaded.
- A push uploads each chunk as it is sealed instead of holding every sealed chunk first, so a large file uses less memory. The record is still written last.

## v0.0.85 - 2026-12-09

### Changed

- The network self-test no longer contacts a third-party site. It checks only your Slatio server.
- The docs and the Security page now state the encryption model plainly: notes are encrypted in transit and at rest in CouchDB, and the Slatio server holds the vault key and can read notes. Slatio Sync is not end-to-end encrypted against the server.

## v0.0.84 - 2026-12-09

### Fixed

- Pairing a fresh Obsidian folder no longer dead-ends when this app already stores keys for the Slatio vault from an older pairing in another Obsidian vault. The pairing dialog now offers "Replace the stored keys" for such a folder. It applies to that one pairing and to the vault named by it. Turned off, pairing is refused as before.

## v0.0.83 - 2026-12-07

### Fixed

- A pull that runs again no longer adds a second conflict copy with the same content.

## v0.0.82 - 2026-12-07

### Fixed

- Conflict copies are named by the device name, not the device id, so you can tell which device made them.
- The pairing step now tells you to type the Obsidian code into Slatio.

## v0.0.81 - 2026-12-07

### Fixed

- Each Obsidian vault on one Mac now keeps its own sync record. Before, a second vault paired to the same Slatio vault shared it and could treat all files as deleted.

### Upgrade note

- After this one upgrade, a note deleted while sync was off or not yet sent can come back.

## v0.0.80 - 2026-12-03

### Added

- Device name rename: the **Device name** field has an **Apply** button that sends the name to Slatio. A name longer than 64 characters after cleaning is refused, not cut. A rename made in Slatio shows in the plugin after the next sync. An Apply made offline is sent at the next sync. The newest rename wins.

## v0.0.72 - 2026-12-03

### Fixed

- Older devices no longer raise an integrity alarm for an authenticated record of a newer version that a checkpoint lists: the device skips it and counts it as covered.

### Changed

- A deleted copy of a record clears its newer-version marker, so a listed checkpoint entry alarms again. Every read re-judges the marker.
- Known limit: this client cannot read a newer record version, so the exemption checks only that the record is authentic and listed, not its content.
- Tests cover the exemption, its loss on a junk or forked copy, retiring and retired keys, and the deleted-copy case.

## v0.0.71 - 2026-12-02

### Fixed

- A conflict copy with identical bytes is reused when the same conflict recurs within the same minute, instead of creating another copy.

## v0.0.70 - 2026-12-02

### Added

- Removed-device notice with a Pair again action.
- Notice for writes the plugin made that are not listed in the device status.

## v0.0.66 - 2026-12-01

### Fixed

- A note cut short by a crash during a write no longer keeps its main name: the plugin marks a write in progress, never merges a note it cannot trust, and keeps the full remote text at the main name (the local bytes go to a conflict copy), so a truncated note does not sync to other devices.
- Sync loses fewer edits: overwrites happen only if the note still holds what was checked, damaged or lost sync stores are rebuilt from the server, open editors are saved before a rename, delete or orphan trash, and a rename keeps its edit and stays a rename in the change queue.
- Two notes whose names differ only in letter case are both kept; the second is renamed and synced.
- The startup scan shows a notice when local sync records are missing and the scan is skipped, and queued changes are found again after a quit.

### Changed

- The change queue drains faster: it stays in send order instead of sorting on every send.
- Device state (login, `seen.json`, `records.json`) stays outside the vault folder, so a copied vault folder does not share it. This was already so; it is now covered by a test.

### Known limits

- Case-only name pair: links are not rewritten. On the device whose note was moved aside, a link to the second note opens the first; the second note stays reachable under its new name and nothing is lost.

## v0.0.65 - 2026-12-01

### Changed

- The plugin is no longer marked desktop only (`isDesktopOnly` is `false`), so Obsidian offers it on iPhone and iPad.

### Fixed

- Pairing error messages and the activity log redact links, URLs, tokens and password values, including unquoted ones.

## v0.0.64 - 2026-11-27

### Fixed

- Pairing on iPhone and iPad now names the device "Obsidian on iOS" and sends platform `ios`; it had sent `macos`.

## v0.0.63 - 2026-11-27

### Changed

- A note emptied on disk while Obsidian was closed is uploaded as an empty note, like any other edit; the startup scan no longer holds empty notes.

## v0.0.62 - 2026-11-27

### Fixed

- Deleting a file whose rename is still queued is now sent. A delete that belongs to a replaced rename waits for the new name's write; this wait does not survive a quit.
- A plain queued rename is kept across a plugin reload.
- A failed rename followed by more renames or edits is replaced by writes and deletes for the affected names.
- Swapping or rotating names no longer gets stuck.
- A send that fails after unload no longer re-queues.

## v0.0.61 - 2026-11-27

### Fixed

- The device status sequence no longer restarts at 1 after a plugin reinstall. Before each status write the plugin reads its own status document and continues above the stored sequence, within Slatio's accepted range. A missing, undecryptable or out-of-range stored value is ignored, and a failed read writes nothing and backs off like a failed write.

## v0.0.60 - 2026-11-27

### Added

- Four approved device messages: `plugin_too_old` and `notes_held_back` in the panel as Needs you, and `device_paired` and `server_data_check_failed` in the panel and as a toast. The plugin owns the wording; unknown codes are still ignored. Documents with an `sm:`, `st:` or `sn:` id are skipped whatever their `t`.

### Changed

- Remote changes arrive within seconds: a long-poll on file records runs a pull as soon as one arrives. The 30 second timer stays as a fallback.
- A failed re-read before a trust alarm waits 5 seconds and runs the whole check once more; it alarms only if the second check also fails. Forks, access, unsupported and local errors still alarm at once.

### Fixed

- Pairing now keeps the header generation floor from the pairing bundle, so a newly paired device refuses an older vault header.

### Known limits

- An older plugin version rejects a saved header floor that has no digest and raises an integrity alarm. This matters only if you downgrade after pairing and before the first header check.

## v0.0.50 - 2026-11-26

### Added

- A status chip on desktop and a dot on the ribbon icon show the sync state: Synced, Syncing, Waiting, Needs you, Stopped or Off.
- The Slatio Sync panel shows the state, the vault, the server, this device, the last pull and push, and what needs you. Open it with the command **Slatio Sync: open sync panel**. On a phone it opens as a sheet.
- The panel lists kept copies of notes edited on two devices. Use **Open copy** to read one, or **Dismiss all**.
- A large-change dialog explains a pause and lists every held note. A pause from this device offers **Not now**, **Restore from Slatio** and **Send changes**. A pause from your other devices offers **Not now** and **Apply changes**.
- **Restore from Slatio** puts back the server copy and moves your local versions to `.trash`. If it cannot finish, sync stops and says why, until you choose **Give up restore** under Unfinished restore in settings.
- Your approval covers only the paths, content hashes or record revisions the dialog showed. A note that changed after that is not sent or restored.
- The pairing confirmation and result dialogs show the steps and the outcome.
- `styles.css` now carries the plugin's look. Install it beside `main.js` and `manifest.json`.
- Device status channel (`docs/STATUS-CHANNEL.md`): with a Slatio marker the plugin reports this device's state to Slatio and shows server notices in a **Messages** area of the panel, each with **Dismiss**. Update and maintenance notices show; no paths, titles or content are sent. Sync never depends on it.

### Changed

- **Rescan vault now** no longer lifts a brake. It opens the large-change dialog instead.
- Toasts appear only for a pause, a stop, a removed device, a copied folder, a successful pairing and answers to your own commands. Each cause shows at most once per 10 minutes.
- Offline, merge, skipped and stuck notices now appear in the panel, not as toasts.
- The command "Show sync status" is now **Slatio Sync: open sync panel**. The old trust and counter text is gone.
- The settings tab is grouped around pairing state: Device name, Pairing, Recovery and Advanced. Button labels are shorter: **Remove pairing…**, **Forget…** and **Replace…**.
- **Device name** is editable when paired. A new name applies at the next pairing.
- A successful pairing says "Paired as <name>." and the dialog says "This device is called <name>. Syncing started."
- File names in NFD form (macOS) now sync. They are normalised to NFC; the format is unchanged.
- A push of a new file name pulls first, so the same name created on two devices ends as a visible conflict copy.

### Fixed

- A new note created at a renamed note's old name while the rename is pending now syncs, and the rename still goes through.
- Renaming a note twice before it syncs sends one rename to the final name; renaming it back to its start name sends no delete.
- A damaged restore record logs only its error type, never part of the file.

### Known limits

- Mass changes made while Obsidian is running are not braked.
- A quit during a restore can leave a moved note duplicated.
- Local pushes still go out while a pull brake is held.
- **Apply changes** also brings in unrelated new notes.
- Not yet verified on iPhone or in a real Obsidian run.
- Some known random-test cases still fail: chaos seeds 7, 9, 11, 12 and 13.
- The device status channel needs Slatio's server side, which is not built yet. Action and security message codes are not defined.

## v0.0.41 - 2026-11-26

### Added

- The pairing confirmation offers "Replace the stored keys" when this device does not own the folder and keys are already stored for its vault. It is off by default. Turning it on replaces those keys once, for that vault only.

### Changed

- The "copied" and "paired again" notices say only what to do. The refusal message is shown whole and says to turn on Replace the stored keys in this dialog. Settings, Advanced: manual connection also has Replace stored keys.

### Fixed

- The plugin-folder scrub no longer logs an error on every load. If the empty `bases` folder cannot be removed, it logs a warning with the error code and no path.

### Known limits

- If this Obsidian folder's data was wiped but the app still holds the vault's keys (the folder has no vault id), the dialog offers no toggle and the Advanced button is missing too. Remove the stored keys through Obsidian, or restore the folder.

## v0.0.40 - 2026-11-25

### Breaking

- Every existing install must pair its vault again once after upgrading. Device state no longer lives in the vault folder, and the old state files are not moved into the new storage. Update every device of a shared vault folder before pairing (see Known limits). The first sync after re-pairing starts from empty state: notes that differ on two devices keep both copies (a "(conflict, ...)" copy), and a note deleted on another device can come back once. Why: file sync and backups copied one device's login and trust memory into another device's folder.

### Added

- This device's identity is kept in device-local storage for each vault. Sync state, accepted records, pending deletes and merge bases are kept in IndexedDB (`slatio-sync-device`), not in the plugin folder.
- A copied vault folder is detected. It shows "This vault folder was copied from another device. Pair it again." and loads no identity.
- Pairing a copy into an app that already holds keys for that vault is refused unless you choose Replace stored keys (one time, with a confirmation).
- Settings action Reset trust memory (with a confirmation) deletes only the stored trust floor.

### Changed

- After the device is paired (an unpaired or copied folder keeps what it had until it is paired), `data.json` keeps only the vault ID, the binding ID, the log level and the device markers. The paired device removes the old state files and the identity fields from it.

### Fixed

- A copied `data.json` no longer gives another device this device's device ID.

### Known limits

- Update the plugin on every device of a shared vault folder before pairing; a device still on 0.0.3x loses its login and local sync state when a 0.0.4x device pairs the folder.
- Restoring a whole-Mac backup restores device state too.
- Reinstalling Obsidian with its app data purged unpairs the device; pair it again.
- Storage eviction on iOS is not verified.
- Two Obsidian windows on one vault share the same stores.

## v0.0.35 - 2026-11-25

### Changed

- When the database refuses this device's login because the device was removed in Slatio, sync stops and the notice says: "This device was removed in Slatio. Pair it again to keep syncing." Show last sync error shows the same sentence. Other access failures keep the older "access" notice.

## v0.0.34 - 2026-11-25

### Changed

- The startup scan does not read a tracked note whose modified time and size match the values recorded at its last sync or scan. Notes that changed are read and checked as before.
- Which copy keeps the original path in a conflict is now decided by file times: the copy with the later modified time keeps the path. Records written by this version carry the file's time; older records carry the upload time. Both copies are kept either way. The comparison uses each device's own clock, so a device with a fast clock wins more conflicts.

### Fixed

- Uploaded notes carry the file's own created and modified times, not the upload time. A fractional time is rounded down; a time that is not a finite number falls back to the upload time.
- Device writes keep the extension fields (`x`) of a note, after an earlier write and in delete markers, so data another version stored there is not dropped on the next edit, except an extra field over 1 MiB, which is dropped from that write with a warning.
- A stamped note that has no stat or an iCloud placeholder is counted as unreadable at startup, not skipped silently.
- Before a pull writes or moves a note, it saves that note's entry without its mtime and size stamp. If that save fails, the pull writes nothing and stops with an alarm. If the app stops after a write, the stamp is already gone and the next start reads the note. If the app stops before the save, nothing was written and the old stamp is still correct.
- An extra record field (`x`) over 1 MiB is dropped from that write with a warning (`file.drop.x`). The note still uploads, deletes or renames. The 1 MiB limit keeps the whole record within the format's 16,777,216-character file record limit.

### Known limits

- An edit made while Obsidian runs that empties a tracked note still uploads the empty version. The empty-file hold applies only to the startup scan, as in 0.0.30 and 0.0.31.
- A pulled file has no recorded mtime and size, so the next start reads and hashes it once more.
- The fast path misses an edit that keeps the size and the modified time identical. This can happen on file systems with coarse modified times (FAT, exFAT, HFS+: 1 to 2 seconds), and after tools that restore the modified time, such as `cp -p` or some backups.
- Extension fields (`x`) are stored in plaintext in `records.json` in the plugin folder, like paths.
- Audit S8 is open: the pairing floor keeps the checkpoint generation but not the header generation. Fixing it needs a change to the format library.

## v0.0.31 - 2026-11-25

### Changed

- The pairing code dialog tells you to type this code in Slatio next to this device and press Allow. Slatio will no longer show the code; this needs a Slatio server with the typed-code Allow, which is not deployed yet. Until then the old Allow still works.

### Docs

- PAIRING.md describes the typed-code Allow: Slatio compares the typed code in constant time, a wrong code answers 409 `code_mismatch` and the request stays open, a missing code answers 400.

## v0.0.30 - 2026-11-24

### Added

- Startup scan: local files that were never synced, edits made while the plugin was off, offline deletes and offline renames are uploaded after a restart. Command Rescan vault now.

### Safety

- Remote deletes need two listings 1.5 s apart that both lack the file, no file on disk, no iCloud placeholder, at most 10 missing per scan, and a disk re-check before the tombstone is written. Otherwise nothing is deleted and a notice says so.
- Empty tracked files are held, not uploaded. A mass edit (more than 20 notes and over 25%) uploads nothing until Rescan vault now confirms it.
- Orphaned old paths, tombstoned paths and unreadable files are skipped and counted; they never become new notes.
- A delete is skipped, not refused or retried, when the file or its iCloud placeholder exists at push time. This covers watcher and restart deletes.
- While the brake or an unstable listing suppresses deletes, untracked copies of absent notes are held, not uploaded as duplicates; the notice counts them.
- On case-insensitive disks a note whose name differs only in letter case from a synced note is not uploaded (skipped with a notice); rename it in Obsidian to change its case.
- If any tracked file has no record (records.json missing or damaged), the startup scan is skipped with a notice.

### Known limits

- Chaos seeds 6, 9, 11 and 12 (phase 2) do not converge in the simulated two-device harness: 6, 11 and 12 end with different file path sets, 9 stalls with a dirty upsert. In these runs the ledger check holds (no recorded edit is lost). That is evidence of no data loss, not a proof, and not convergence.
- A runtime edit that empties a note uploads the empty note. The empty-file hold applies only to the startup scan.
- The startup scan reads and hashes every tracked file at each start. There is no mtime or size fast path yet.
- Case-only collision limit: On case-insensitive disks a note whose name differs only in letter case from a synced note is not uploaded (skipped with a notice); rename it in Obsidian to change its case.

## v0.0.24 - 2026-11-24

### Fixed

- Uploads were refused because the record device field held the device name; the plugin now uses the server-assigned device id.

## v0.0.23 - 2026-11-24

### Added

- A refused or stuck upload shows its reason; Show last sync error includes it.

### Fixed

- Case-only note renames on macOS are no longer refused.

## v0.0.22 - 2026-11-24

### Fixed

- Saving local sync state failed inside Obsidian because renaming over an existing file is refused; state files are now replaced safely, a leftover .tmp is recovered, and a local storage error is reported as such instead of as an integrity failure.

## v0.0.21 - 2026-11-24

### Added

- The sync alarm shows the cause of an unexpected integrity failure; command Show last sync error.
- Format library: pairing bundle version 2 carries the vault binding id `ovid` (16 random bytes, base32); `newOvid()` and `isOvid()` are exported. Bundle version 1 is refused. Pairing vectors move to bundle version 2 (kept in the private source repository).
- Python pairing verifier checks bundle v2 and the vault binding id.
- Docs: `docs/PAIRING.md` describes the vault binding (one Obsidian vault per Slatio vault), the claim fields `ovid` and `ovname`, the `binding_mismatch` refusal and bundle version 2.

## v0.0.20 - 2026-11-24

### Added

- Vault binding: each Obsidian vault keeps a binding id (`ovid`) in its plugin settings. Pairing sends it, and Slatio refuses a device whose binding belongs to another Slatio vault, with a plain message. Pairing stores the id; it is not a secret.
- Forget vault binding: a new button under Advanced (shown when unpaired) and a command. The next pairing decides the Slatio vault of this Obsidian vault.
- Merge warning before pairing a never-paired vault that holds notes: the confirmation shows the note count and that both sets are merged into one vault. The button reads "Pair and merge".

### Changed

- Pairing reads bundle version 2, which carries the binding id. This plugin needs a Slatio server that sends bundle version 2. An older bundle is refused with "update the plugin or the server" and nothing is stored.
- Remove pairing keeps the binding id, so pairing the same Obsidian vault again works.

## v0.0.12 - 2026-11-24

### Fixed

- Pairing could not store its secrets: Obsidian only accepts lowercase ids in secret storage and the plugin used camelCase ids. Secret ids are now lowercase with dashes; old ids are still read. The real cause of a secret storage failure is now shown.

## v0.0.11 - 2026-11-24

### Fixed

- Every request failed inside Obsidian with Illegal invocation because the timeout wrapper called setTimeout through an object; pairing now reaches Slatio and sync requests work.
- Pairing errors keep the real error name and message.

## v0.0.10 - 2026-11-24

### Added

- Plugin pairing client with bounded requests and polling, link handler, code comparison and secure storage with rollback; manual developer connection is under Advanced.
- Slatio server (branch `slatio-sync/pairing`): Devices page for creating pairing links, comparing codes, allowing or denying devices, and removing device access.
- Network self-test command.
- JSON Lines plugin log with rotation at 2 MB and 5 files kept, plus a sanitizer for sensitive values.
- Log level setting and a Copy last 200 log lines command.

### Changed

- Pairing stores vault keys, the authority key and CouchDB password under the paired vault's id. Before, they were stored under an empty vault id, so a successful pairing still showed "Not paired" and sync could not start.
- Pairing uses the Obsidian routing key, loads dynamically, and shows visible errors when pairing fails.

### Fixed

- (nothing yet)

## v0.0.1 - 2026-11-20 to 2026-11-23 (developer builds)

### Added

- Design phase (Phase 0) started: architecture, security model and decision records.
- Format spec v1 draft 0.2 (docs/FORMAT.md) after an outside review: signed header and checkpoint, record generations, separate subkeys, full envelopes.
- Phase 0 spikes: device probe plugin (spikes/device-probe) and vault size measurement (spikes/s3-vault-size.md).
- Decisions 0015 (full integrity protection) and 0016 (Mac-first device testing); Mac probe results (spikes/s1-mac-results.md); format spec draft 0.2 approved as build basis.
- Format library `@slatio/sync-format` (Phase 1): encoding, keys, envelopes, file records, chunks, key wraps, signed header and checkpoint, document routing; test vectors (vectors/v1.json) with positive and negative cases.
- Independent Python vector verifier (packages/sync-format/verify-py) and an Obsidian plugin that runs the vectors on a device (packages/sync-format/obsidian-runner).
- Format spec 1.0: the library passes all vectors in Node, Python and Obsidian on macOS.
- Decision 0017: Mac and iPhone only; Android is out of scope for v1.
- Acceptance harness: in-memory fake CouchDB, simulated Slatio side that signs checkpoints, ten scripted two-device scenarios and a seeded chaos test with injected faults (`npm test` in plugin/).
- Decisions 0018 (Phase 2 test approach) and 0019 (checkpoint note list, format 1.1).
- Plugin skeleton: developer settings and a secret storage wrapper (no sync yet).
- CouchDB remote client with typed errors, a retry helper, a read-only live test against slatio-sync-dev, and a probe command for the connection.
- Device trust check: verifies the signed header and checkpoint (FORMAT 8.1) and raises an alarm latch on failure; not yet wired into sync.
- Pull engine: accepts only records that pass the format rules, runs the trust check, writes verified files, sends deletes to the trash, leaves locally changed files alone, and stops a pass that would change more than 20 files and more than 25% of the vault; not yet wired to Obsidian events.
- Plugin request timeouts (30 seconds; long-polls get 10 seconds more) and an Obsidian vault adapter that checks every path and deletes through the trash setting.
- The known limits of the developer build are listed in plugin/README.md.
- Plugin change queue retries failed pushes with a growing delay, shows notices for stalls, pulls and alarms, and matches its own writes by content.
- Plugin push engine (edits, renames, deletes), a runtime with a plugin-folder file store, a change queue wired to Obsidian events, and a 30-second pull in a developer build for a test vault.

### Changed

- Pull reads the checkpoint before the changes feed, so a newer checkpoint cannot raise a false coverage alarm.
- Push checks only the signed header; the full check no longer runs at push time, which removes a race.
- Two files at one path: the smallest file id keeps the name and the other gets a conflict-copy name on every device. Same-path records now converge.
- A chunk that already exists is accepted when it decrypts to the same content, so a rename is no longer rejected by a byte-identical check.
- Clarified the Slatio-side reaction to faults and contradictions; no change to documents or vectors.
- Plugin: remote edits merge into local edits line by line for text, key by key for JSON and canvas; on a conflict the newer edit stays in the note and the other version is kept as a conflict copy, a note edited on one device and deleted on another comes back, and notices show counts only.
- Plugin: the merge base is verified against the last synced hash and removed for deleted notes, merged and conflicted notes are pushed right away, a local edit made during a pull is no longer overwritten, conflict copy names are truncated to fit, JSON merge handles special keys, large integers and local order.
- Plugin: merges keep the byte order mark, edits on neighbouring lines merge instead of conflicting, and a push that fails leaves the merge base untouched.
- Plugin: files larger than 50 MB on mobile or 200 MB on desktop are skipped in both directions and counted in a notice.
- Plugin: records under a legacy v1 checkpoint are accepted by the per-record rules; no coverage check applies to them.
- Plugin: a push no longer stops when a pull holds a file for retry.

### Fixed

- Format library: copy Node Buffer input correctly before WebCrypto calls (it hashed the wrong bytes).
- Plugin: delete and recreate at the same path works, case-only renames and init retry are fixed, failed pushes keep retrying with a growing delay and show as stuck, pending edits are saved on unload and re-queued at start, and http addresses are refused except localhost (also for the probe).
- Plugin: a file renamed locally during pull (a collision loser) is now pushed under its new path; before, no record carried that path and the copy never converged. Chaos acceptance: phase 1 (no deletes or renames) passes on all 25 seeds with the ledger check; phase 2 still fails on seeds 1, 4, 5, 6, 9, 11, 12.
- Plugin: the pull never advances its sequence past an accepted live record with no terminal outcome; such a record is retried as dropped-unaccounted. Conflict-copy restores are no longer skipped by the local-delete safeguard. Chaos phase 2 known failures are now seeds 1, 5, 6, 9, 11, 12.
- Plugin: a local delete survives a same-content remote rewrite. The pull kept the state entry but queued no event, so the delete was never sent; the pull now reports it and it is queued as a forced delete.
- Format library: pairing protocol and test vectors, independently checked by the Python verifier.
