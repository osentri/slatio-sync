# 0005. Conflict copy location: next to the note

Status: Accepted
Date: 2026-11-20

## Context

When two devices edit the same lines of a note, and the merge is not safe, one version must be kept. The copy needs a location.

## Decision

Save the other version as a sibling note in the same folder, named `Note (conflict, <device name>, <date time>).md`. Conflict copies are ordinary notes.

## Alternatives considered

- One "Conflicts" folder for all copies.

## Consequences

- Apple iCloud Drive and Obsidian Sync also place copies next to the note, so the behaviour is familiar.
- Slatio search and agents find conflict copies as normal notes. Slatio tags them in results.
- A review modal lists all conflicts, so the user does not need a folder to find them.
