# Install Slatio Sync

Install Slatio Sync from Obsidian's Community plugins. You can also copy three release files into your vault.

## Requirements

- Obsidian 1.13.0 or later (`minAppVersion` in `manifest.json`).
- macOS or iPhone. These are the platforms for version 1. Other platforms are unverified or unsupported; see [Compatibility](../COMPATIBILITY.md). See [Limits](limits.md).

## Install from Community plugins

1. Open Settings, then Community plugins. Turn off Restricted mode.
2. Select **Browse**. Search for **Slatio Sync**.
3. Select **Install**, then **Enable**.
4. Check that the **Slatio Sync** ribbon icon appears.

### Move from BRAT

If you installed Slatio Sync with BRAT, remove it from BRAT first. Then install it from Community plugins as above. The plugin docs do not say whether this keeps your pairing. If sync asks you to pair the device again, do so.

## Install by copying files

1. Download the release files `main.js`, `manifest.json` and `styles.css` from the Releases page of the Slatio Sync repository.
2. Create the plugin folder in your vault. The plugin ID is `slatio-sync`.
3. Copy the three files into the plugin folder.
4. Open Obsidian. Turn off Restricted mode.
5. Open Settings, then Community plugins. Enable **Slatio Sync**.
6. Check that the **Slatio Sync** ribbon icon appears.

Run these commands in a terminal. Replace `<vault>` with the path to your vault folder. Replace `<release>` with the folder that holds the release files.

```sh
mkdir -p "<vault>/.obsidian/plugins/slatio-sync"
cp "<release>/main.js" "<release>/manifest.json" "<release>/styles.css" "<vault>/.obsidian/plugins/slatio-sync/"
```

The final folder layout is:

```text
<vault>/.obsidian/plugins/slatio-sync/
  main.js
  manifest.json
  styles.css
```

## Update

Update the plugin on every device that shares this vault before you pair another device.

If you installed from Community plugins:

1. Open Settings, then Community plugins.
2. Select **Check for updates**.
3. Select **Update** next to **Slatio Sync**.

If you copied the files, update them by hand:

1. Quit Obsidian.
2. Replace the three files with the new release files.
3. Start Obsidian.

## Next step

Go to [Set up sync](setup.md) to pair the vault with a Slatio server.

## Verified against

- manifest.json
- plugin/build.mjs
- styles.css
- plugin/README.md (install steps, update warning)
- plugin/src/main.ts (ribbon icon, plugin ID)
- plugin/src/settings-tab.ts
- CHANGELOG.md (v0.0.65, mobile support)
