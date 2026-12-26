# Contributing

Contributions are welcome. Open an issue first for anything larger than a small fix, so we can agree on the approach.

## Terms

Slatio Sync is licensed under the [Apache License, Version 2.0](LICENSE). Under section 5 of that licence, a contribution you submit is licensed under the same terms (inbound equals outbound). Only submit work that you have the right to license this way. There is no separate contributor agreement for this repository.

## Before you open a pull request

- Run `npm ci` and `npm run lint` at the root, `npm run check` and `npm test` in `plugin/`, and the tests in `packages/sync-format/` if you changed the format library.
- Keep one change per pull request, and update the user docs in `docs/user/` when behaviour changes.
- Do not include secrets, vault contents or personal data in code, tests or logs.

## Security problems

Do not open a public issue. Report them privately as described in [SECURITY.md](SECURITY.md).
