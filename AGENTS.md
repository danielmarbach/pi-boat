# Agent Instructions

Instructions for AI coding agents (and contributors) working in this repository.

pi-boat is a pi extension: with `pi --boat`, pi stays on the host and its tools run in a boat VM. `README.md` says what
it does for users, `docs/approach.md` why it works that way. Keep both true when behaviour changes; error messages
quoted in the README's troubleshooting table must match the code.

## Layout

- `extensions/index.ts`: the entry file. It sets up the guards before it loads anything else, so it imports nothing
  from this package statically.
- `src/main.ts` connects pi's events to `src/session.ts` (one session's VM) and `src/tools.ts`, `src/guard.ts`.
- `src/commands.ts`, `src/remove.ts`: `/boat`. `src/commits.ts`, `src/deliver.ts` work on the host repository only;
  `src/vm-commits.ts` moves commits between it and the VM.
- `src/onboard.ts`: `/boat init` on the host; `src/init-helper.ts` is the guard of the pi it starts, and that guard is
  what keeps it read-only. `src/init.ts`: `/boat init` in a boat session. `src/prompts/`: the tasks they give the agent.
- `vm/`: scripts that run in the VM.
- `test/fixture/`: the fake `boat`, the container VM, the scripted model.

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
3. Open a pull request with this change, `Release x.y.z`, and create the milestone `vx.y.z` if there is none.
4. Once it is merged and CI on `main` is green, push a `vx.y.z` tag for that commit of `main`. Publishing to npm can't
   be undone, so an agent asks before it pushes a tag.

Pushing the tag triggers [`.github/workflows/publish.yml`](./.github/workflows/publish.yml),
which verifies the tag matches `package.json`, runs typecheck/tests, publishes to npm, creates a
GitHub release from the matching `CHANGELOG.md` section, and closes the milestone titled `vx.y.z`.

## Pull requests

`main` is protected: every change needs a pull request and a green `build-and-test` on both Node versions. Pull requests are squashed, so the
title becomes the commit message on `main`.

## Safety rules

pi-boat exists to keep commands off the host and host secrets off the VM.

- A failure never falls back to running something on the host.
- Nothing from the host environment, shell configuration or SSH configuration reaches the VM.
- Never run the real `boat` CLI in development or tests: it costs money and uses a personal
  account. Tests use the fake in `test/fixture`.
- Never start a command a second time when its outcome is unknown.
- What the VM sends is untrusted: validate ids, names and paths before using them on the host. Show its text, and a
  project's, only through `printable`, unless pi's renderer strips it. Bound what is collected from it, and never throw
  in a callback of the connection: that crashes pi.
- A project's `.pi/boat.json` widens what is uploaded or spent only after the user saw it and said yes.
- Use argv, not shell strings; where a shell is needed, use a fixed script with positional
  parameters.
- A delivery changes only `refs/boat/`, `boat/<branch>` and, when the user says so, fast-forwards the branch. Never
  merge or push for the user, and never deliver unsigned without asking.
- Delete a VM only after listing what would be lost, and forget it only once boat says it is gone.
- A pi started by a test gets a temporary `PI_CODING_AGENT_DIR` and `PI_OFFLINE=1`.
- For every safety test, check once that it fails when the protection is removed.

## Tests

- `npm run typecheck`
- `npm run test:unit`: no network and no Docker.
- `npm run test:integration`: needs Docker, `ssh` and `ssh-keygen`. Containers and images are
  named `pi-boat-test-*` and containers are removed when the tests end.
- `npm test`: unit and integration.
- `npm run test:live`: a real boat VM. Only a person runs it (`PI_BOAT_LIVE=1`); never an agent, and never CI.
- Tests that sign use a throwaway key and their own git config (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`), never
  the machine's identity or agent.

Unit tests need git 2.34 or newer and `ssh-keygen` for signing.

The scripts in `vm/` run in the VM: standard library only, Python 3.10 or newer.
