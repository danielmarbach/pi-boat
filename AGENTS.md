# Agent Instructions

Instructions for AI coding agents (and contributors) working in this repository.

## Changelog

This project keeps a [`CHANGELOG.md`](./CHANGELOG.md) following the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

- **Always update `CHANGELOG.md` under `[Unreleased]`** when a change affects users of the
  pi-boat extension: new features, behavior changes, configuration changes, bug fixes, or
  removals.
- **Always focus on the user-facing parts.** Describe what changed for someone installing or
  using pi-boat, not internal refactors, implementation details, or test-only changes.
  Skip the changelog entry entirely for changes that have no observable effect on users.
- Use the `Added` / `Changed` / `Fixed` / `Removed` subsections under `[Unreleased]`,
  creating them as needed.
- Keep entries under `[Unreleased]` for ordinary changes; do not invent a version heading for
  them. Cutting a release moves them under a new dated heading — see Releasing.

## Releasing

Nothing cuts the changelog automatically, so prepare the release by hand:

1. Bump `version` in `package.json` and in `package-lock.json` (both the top-level field and
   `packages[""].version`).
2. Move the `[Unreleased]` entries in `CHANGELOG.md` under a new `## [x.y.z] - YYYY-MM-DD`
   heading, leaving `[Unreleased]` empty at the top.
3. Commit, then push a `vx.y.z` tag that matches the version.

Pushing the tag triggers [`.github/workflows/publish.yml`](./.github/workflows/publish.yml),
which verifies the tag matches `package.json`, runs typecheck/tests, publishes to npm, creates a
GitHub release from the matching `CHANGELOG.md` section, and closes the milestone titled `vx.y.z`.

## Safety rules

pi-boat exists to keep commands off the host and host secrets off the VM.

- A failure never falls back to running something on the host.
- Nothing from the host environment, shell configuration or SSH configuration reaches the VM.
- Never run the real `boat` CLI in development or tests: it costs money and uses a personal
  account. Tests use the fake in `test/fixture`.
- Never start a command a second time when its outcome is unknown.
- What the VM sends is untrusted: validate ids, names and paths before using them on the host.
- Use argv, not shell strings; where a shell is needed, use a fixed script with positional
  parameters.
- A pi started by a test gets a temporary `PI_CODING_AGENT_DIR` and `PI_OFFLINE=1`.
- For every safety test, check once that it fails when the protection is removed.

## Tests

- `npm run typecheck`
- `npm run test:unit`: no network and no Docker.
- `npm run test:integration`: needs Docker, `ssh` and `ssh-keygen`. Containers and images are
  named `pi-boat-test-*` and containers are removed when the tests end.
- `npm test`: unit and integration.

The scripts in `vm/` run in the VM: standard library only, Python 3.10 or newer.
