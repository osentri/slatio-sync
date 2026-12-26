# Privacy

Slatio Sync is an Obsidian plugin. It has no accounts of its own and no analytics.

## What leaves your device

- The plugin talks only to the Slatio server you pair it with, and to the CouchDB database address that server gives your device when you pair. It contacts no other host.
- Pairing sends your device name and, if present, an install identifier to the Slatio server.
- Sync sends your vault to the CouchDB database as encrypted records. File names are hidden, and the database sees only ciphertext, random ids and rough file sizes.
- The Slatio server holds the vault keys: the pairing step gives them to your device. A compromised server can expose your vault (see SECURITY.md).

## What is stored on your device

- Plugin settings hold the server and database addresses, the database user name, the vault and device ids, and your log level.
- The CouchDB password, the vault keys and the server's public key are kept in Obsidian's secret storage, not in the settings file.
- Sync bookkeeping (sync state and the list of kept copies) is stored locally.
- Device identity and trust are kept in the vault's local storage.
- Logs are written to the plugin's `logs` folder. Web addresses in logs have any credentials removed.

## What is not collected

- No telemetry, analytics, advertising or crash reports.
- Logs are not sent anywhere. They leave your device only if you copy them yourself.

## Your control

- Remove pairing in the plugin settings to clear the stored secrets and addresses for that vault.
- Uninstalling the plugin removes its files; your notes stay in your vault.
