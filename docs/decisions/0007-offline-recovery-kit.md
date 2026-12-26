# 0007. Offline recovery: a printed Recovery Kit

Status: Accepted
Date: 2026-11-20

## Context

The vault key lives in Slatio, and Slatio reads notes to serve agents. If the Slatio server is lost, the vault must still be recoverable. Relying only on Slatio and the owner's backups leaves no way back if both are lost.

## Decision

Generate a Recovery Kit once from Slatio and keep it offline. It holds a random recovery key and the vault id. The recovery key unwraps the vault key and the authority key from the `kw:<kid>:recovery` record. The recovery key is used only for the Recovery Kit. Devices never type it.

## Alternatives considered

- Rely on Slatio and the owner's backups only. Rejected: no recovery if both are lost.

## Consequences

- The KDF for the Recovery Kit (Argon2id or PBKDF2-SHA-256) is decided in spike S1.
- Users must store the kit offline. The Recovery Kit flow needs its own UI copy and docs.
