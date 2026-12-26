# @slatio/sync-format

The Slatio Sync format v1: encoding, key derivation, AES-GCM envelopes, file records, FastCDC chunks, key wraps, the signed vault header and checkpoint, and document routing. The plugin and the Slatio server both use it.

Status: implements format spec 1.0. Not published.

## Build and test

    npm install
    npm test          # build, then 71 Node tests against vectors/v1.json and vectors/v1.1.json
    npm run vectors   # regenerate vectors/v1.json (review the diff: vectors are normative)

## Other checks

- `verify-py/`: an independent verifier in Python, written from the spec alone. Setup and use: [verify-py/README.md](verify-py/README.md).

## Rules

- No runtime dependencies; WebCrypto, CompressionStream and DecompressionStream only, so it runs in Obsidian mobile.
- The vectors are normative. A change that alters them is a format change.
- DEFLATE output differs between implementations: a compressed chunk is checked by opening it, not by comparing bytes.

Spec: [../../docs/FORMAT.md](../../docs/FORMAT.md)
