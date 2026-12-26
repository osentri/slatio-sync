# 0002. Wire format: Slatio Sync format v1 now

Status: Accepted
Date: 2026-11-20

## Context

LiveSync's v2 format has weaknesses in the parts a format cannot change later without a full rebuild: file ids (visible names), chunk ids (non-cryptographic, equal content linkable), keys (one passphrase, full rebuild to change) and credentials (one shared login). Its chunking re-uploads much of a large file after a small edit. The test database and a later cutover make a new format affordable now.

## Decision

Build Slatio Sync format v1 now. It uses random 128-bit file ids, encrypted paths, HMAC-SHA-256 chunk ids, content-defined chunking (FastCDC, average 64 KiB), a random vault key with key epochs, one CouchDB login per device, and reserved record types for every v2 feature. Format v1 records never change in meaning.

## Alternatives considered

- Keep the LiveSync v2 format. Smallest build (reuses Commonlib), but keeps the weaknesses above.
- CRDT storage (Yjs or Automerge per note). Rejected for v1; a CRDT update log is a reserved record type for v2 co-editing (see [0009](0009-snapshot-text-model.md)).
- Slatio as the only sync endpoint (gateway). Rejected for v1; kept as an option for other transports in v2.
- Deterministic path ids (HMAC of the path). Rejected: renames change the id, and equal paths stay linkable.

## Consequences

- Larger build: format library, second Slatio adapter, converter.
- The format spec in `docs/FORMAT.md` needs review before implementation.
- LiveSync and Slatio Sync no longer share one database.
