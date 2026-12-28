# Release the plugin

The community directory and Obsidian read releases from the public repository.

## Assets and tag

- A release holds three assets: `main.js`, `manifest.json` and `styles.css`.
- The tag equals `version` in `manifest.json`, for example `0.1.1`. It has no `v` prefix.
- `npm ci && npm run build` at the repository root writes `main.js` there. `manifest.json` and `styles.css` are committed at the root. The directory rebuilds the source and compares the result, so build release assets with these commands and the committed lockfile only.

## Before you tag

1. Set the version in `manifest.json`, `plugin/package.json`, `versions.json` and `CHANGELOG.md`.
2. Run `npm ci`, `npm run lint` and `npm run build` at the root. Run `npm ci`, `npm run check` and `npm test` in `plugin/`.
3. Push the default branch. The directory reads `manifest.json` from its head.

## Release

1. Create the tag and push it:

   ```sh
   git tag -a 0.1.1 -m 0.1.1
   git push origin 0.1.1
   ```

2. `.github/workflows/release.yml` builds the assets, attests them and creates a draft release. Its notes are the `## v<version> - <date>` section of `CHANGELOG.md` for the tag. The job fails if that section is missing or empty.
3. Check the notes, then publish the draft.

## First submission only

1. Sign in at community.obsidian.md and connect your GitHub account.
2. Use **Review branch** on the entry to preview the automated review.
3. Add the plugin. Choose the pricing type "Optional payment", because the plugin needs a Slatio account.
