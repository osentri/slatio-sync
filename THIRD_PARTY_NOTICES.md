# Third-party notices: Slatio Sync

Slatio Sync is the Obsidian plugin in this repository. This file lists the third-party software that ships with the plugin.

## Shipped with the plugin

The plugin bundle (`plugin/main.js`, built by `plugin/build.mjs` with esbuild) contains only the plugin's own code. The `package.json` in `plugin/` lists no runtime `dependencies`, and `plugin/package-lock.json` has no production entries (every package is a development dependency).

The `obsidian` package is marked external in the build. It provides the Obsidian API at runtime and is not copied into the bundle.

## Development and test tools (not shipped)

These packages are used to build, type-check and test the plugin. They are not distributed with it:

- esbuild (MIT), typescript (Apache-2.0), vitest (MIT), obsidian (type definitions, MIT)
- and their transitive development dependencies, all listed in `plugin/package-lock.json`.

## Licence texts

Each listed package carries its own licence. The plugin's own licence is Apache-2.0 (see LICENSE).
