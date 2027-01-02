# Slatio Sync

Slatio Sync is an Obsidian plugin that keeps your vault in sync across your devices. It uses your own CouchDB database and the Slatio server. It replaces the Self-hosted LiveSync plugin.

See [CHANGELOG.md](CHANGELOG.md) for the current version and what changed.

## Requirements

- A Slatio server and a Slatio account. The plugin does nothing on its own: it syncs your vault only with the Slatio server you pair it with. You pair a device from Slatio.
- Obsidian 1.13.0 or later. Tested on macOS and iPhone. iPad, Windows and Linux: unverified. Android is expected to work but has not been tested yet. The plugin does not use Node.js or Electron APIs. See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Why

You get four things: a Pair button, a status chip and ribbon icon, a sync panel that lists kept copies, and a short settings page. Nothing else needs your attention during normal work.

Inside, your vault is stored in CouchDB in a new format. File names are hidden, and each device has its own login. Your devices merge edits to Markdown notes where it is safe. When a merge is not safe, both versions are kept, so no word is lost.

## How it works

1. **Install.** In Obsidian, open Settings, then Community plugins. Select Browse, search for "Slatio Sync", select Install, then Enable. See [Install](docs/user/install.md) to copy the release files by hand instead.
2. **Pair.** In Slatio, press "Pair a device". Slatio shows a link and a QR code. Open the link on your device, or scan the code. Your device shows a 6-digit code. Type that code in Slatio, then press Allow.
3. **Sync.** The plugin connects and syncs. A device that already has your notes only checks them. It does not upload or duplicate them.
4. **Watch the status chip.** It shows Synced, Syncing (with the number of files left), Waiting, Offline, Needs you, Stopped or Off. On a phone or tablet it is a button in the note header. Open the Slatio Sync panel for details. There are no dialogs during normal work.
5. **Review kept copies when you choose.** If two devices edited the same lines of a note, the newest edit stays in the note. The other version is saved as a copy next to it. The panel lists the copy under Kept both versions. Use Open copy to read it, or Dismiss all when you are done.

## Security

Your devices and the Slatio server hold the keys. The CouchDB host, its disks and its backups see only ciphertext, random ids and rough file sizes, not file names. Slatio reads your notes to serve AI agents, so a compromised Slatio server can expose your vault. See [SECURITY.md](SECURITY.md) for the full threat model.

## Network use and privacy

- The plugin sends network requests only to two places, and both come from your Slatio server, not from the plugin: the Slatio server you pair it with (the address in your pairing link), and the CouchDB database address that server gives your device when you pair. It contacts no other host.
- It uses Obsidian's `requestUrl` for all sync and pairing requests. The "Network self-test" command also tests the browser `window.fetch` path (the only use of `window.fetch`), against the same server.
- It sends no telemetry, analytics, ads or crash reports. Plugin logs stay in the plugin folder on your device and leave it only if you copy them yourself.
- Your notes leave the device only to sync with your Slatio server. The plugin reads and writes files inside your vault, and its own folder under `.obsidian/plugins`.
- The plugin is free to install. A Slatio account is required to use it.

### Access to your vault and clipboard

- The plugin lists every file in your vault, because it syncs the vault's files. It also counts your notes during pairing. It has no file exclusions.
- It writes to the clipboard only when you press a copy button in settings or in the pairing error dialog. It never reads the clipboard.

## Privacy, price and server

- [PRIVACY.md](PRIVACY.md) lists what leaves your device, what is stored locally, and what is not collected.
- Slatio Sync is free and will stay free. It works with the free Slatio Server Community edition. A commercial server edition also exists and its source is not published.
- Using the plugin requires a Slatio server and a Slatio account on that server.
- The Slatio server source is not published yet.

## Documentation

- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): supported Obsidian versions, platforms, servers and format versions.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): components, sync engine, backends, diagrams.
- [docs/FORMAT.md](docs/FORMAT.md): the storage format (format v1).
- [SECURITY.md](SECURITY.md): threat model and the encryption model (server-trusted).
- [docs/decisions/](docs/decisions/): the decisions behind the design.
- [CHANGELOG.md](CHANGELOG.md): release history.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Slatio Sync is licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).
