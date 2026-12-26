# 0012. v2 order

Status: Accepted
Date: 2026-11-20

## Context

v1 leaves several items for v2: settings and plugin sync, public release, other transports, sharing and real-time co-editing. Each needs its own spec and approval before build.

## Decision

Build v2 in this order: V2-1 settings and plugin sync, V2-5 public release, V2-2 other transports, V2-3 sharing, V2-4 real-time co-editing.

## Alternatives considered

- No other order was recorded in the design record.

## Consequences

- Settings sync comes first, because it is the item the owner misses first after leaving LiveSync.
- Public release follows once v1 is stable, since it is cheap at that point.
- The larger items come last.
- Format v1 reserves the record types for all five items, so the order changes no format.
