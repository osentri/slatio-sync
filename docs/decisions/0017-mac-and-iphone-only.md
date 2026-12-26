# 0017. Mac and iPhone only

Status: Accepted
Date: 2026-11-20

## Context

Alex has no Android device. Testing and support need a real device, so Android cannot be tested or supported in v1. This narrows decision 0016, which planned phone probes on iPhone and Android.

## Decision

Slatio Sync supports macOS and iPhone. Android is out of scope for v1. iPhone testing starts only after everything passes on the Mac, the test database is connected and the plugin is ready to install (start of Phase 6).

## Alternatives considered

- Keep Android in scope and test it without a device.
- Add an Android emulator test only.

## Consequences

- Android users are not supported in v1.
- The format stays platform-neutral, so Android can be added later with its own device test.
- The iPhone runs the device probe and the format runner at the start of Phase 6.
- Decision 0016 stays in force for the Mac-first order. Its phone scope now means iPhone only.
