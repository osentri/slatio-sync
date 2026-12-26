# 0013. Sync backend per vault: LiveSync or Slatio Sync

Status: Accepted
Date: 2026-11-20

## Context

Slatio users may have LiveSync vaults today. Moving a vault to Slatio Sync is a one-time conversion. Testing Slatio Sync needs a second vault next to the production vault. An earlier revision of the plan assumed Slatio Sync replaces LiveSync and does not coexist with it.

## Decision

Slatio supports two sync backends per vault, LiveSync and Slatio Sync, and keeps both for good. The backend is chosen once, when a vault is added ("Sync with: Slatio Sync / Self-hosted LiveSync"). It is stored with the vault connection and shown read-only afterwards. Slatio Sync is the default for new vaults once v1 is released.

There is no toggle on an existing vault. "Copy to a new Slatio Sync vault" creates a new vault with its own database and vault id. The LiveSync vault stays unchanged until it is retired.

## Alternatives considered

- Slatio Sync only, with no LiveSync coexistence (the earlier revision's position on coexistence).

## Consequences

- Slatio picks the adapter per vault. Tools, index, search and agent access work the same on both backends.
- The Devices page appears only for Slatio Sync vaults.
- The LiveSync adapter, its Commonlib pin and its tests stay in the codebase.
- Two vaults can run side by side for testing.
