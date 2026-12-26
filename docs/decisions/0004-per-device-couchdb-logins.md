# 0004. Device credentials: per-device CouchDB logins from the start

Status: Accepted
Date: 2026-11-20

## Context

LiveSync uses one shared CouchDB login for all devices. Removing one device would mean changing the login for all of them. The devices need to reach the database directly, and each one needs its own revocation.

## Decision

Each device gets its own CouchDB login, a member of the vault database only, created by the Slatio pairing service. Removing a device in Slatio deletes its login at once.

## Alternatives considered

- Shared login for all devices (LiveSync's model). Rejected: no per-device revocation.
- Slatio as the sync gateway, with no direct CouchDB access for devices. Rejected for v1: makes Slatio uptime a hard dependency for every edit and adds server load. Kept as an option for other transports in v2.

## Consequences

- Slatio needs a CouchDB admin credential to manage `_users` entries and database `_security` members. It is stored in Slatio's credentials store and used only for those two things. It needs a security review.
- Devices need Slatio reachable during pairing, and CouchDB reachable at all times.
