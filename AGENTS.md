Figbird caches data and applies realtime events for React + Feathers applications.

After code changes, run:

- `npm run tsc` for types
- `npm run lint` for lint
- `npm run ava` for tests
- `npm run test` for the full suite

Prefer precise types over `any`. If `any` is necessary for a public API or test, use a focused `oxlint-disable-next-line` comment.

## Changelog

`CHANGELOG.md` is for people who use the library. Each entry tells them what changed for them, as briefly as possible.

- Write what a consumer will notice or has to do: a new API, changed behaviour, a fix, a breaking change.
- Leave out implementation details, internal names, edge cases and the reasoning behind decisions. Those belong in the PR description or `DESIGN.md`.
- One short bullet per change. An entry that needs sub-bullets or a second paragraph is too detailed.
- File entries under the next version's heading, never under "Unreleased": the next minor for new features, changed behaviour or breaking changes, the next patch when there are only bug fixes. The release commit bumps `package.json`.
