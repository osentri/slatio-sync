# 0009. Text model: snapshots with three-way merge now, CRDT log reserved

Status: Accepted
Date: 2026-11-20

## Context

Live co-editing needs a CRDT (Yjs or Automerge, as YAOS and Relay do). Every writer must then speak CRDT, including Slatio agents and external editors. History grows and needs compaction. The owner edits alone on several devices, where a three-way merge already gives a quiet result.

## Decision

v1 stores Markdown as snapshots, merged with a three-way merge (diff-match-patch, base = last synced text). Format v1 reserves the record type `yl` for a per-note CRDT update log, to be added in V2-4. The snapshot stays the source for Slatio and agents.

## Alternatives considered

- CRDT from the start (Yjs or Automerge per note). Not chosen for v1: more writers must speak CRDT, and history needs compaction.

## Consequences

- Merge only when edits do not overlap. Otherwise keep both (see the conflict table in `docs/ARCHITECTURE.md`).
- Adding co-editing later changes no v1 record.
