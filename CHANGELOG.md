# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries describe changes from the perspective of someone installing or using
pi-boat — what changed for them, not how it was implemented internally.

## [Unreleased]

## [0.3.0] - 2026-12-29

### Changed

- [pi-tgrep](https://github.com/danielmarbach/pi-tgrep) now steps aside automatically in a boat session, so
  `PI_TGREP_DISABLED=1` is no longer needed with `pi --boat`. pi-boat announces `{ active: true, source: "pi-boat" }`
  on `pi.events` as `pi:tools-remote` (and `{ active: false }` at session end); extensions running the tools remotely
  can use the same event.

## [0.2.1] - 2026-12-27

### Changed

- Runs on Node.js 22.19 and newer, as pi does. Until now it asked for Node.js 24.
- Uses version 1.12.0 of pi's library for remote execution.

## [0.2.0] - 2026-12-26

### Added

- `/boat init` prepares a repository before there is a VM. In a normal pi session, the agent reads the repository and
  proposes a setup script and, if needed, a Compose file. You see them before pi-boat writes and commits them. Text after
  the command is passed on to the agent. In a boat session, the agent writes and tests the setup in the VM instead.
- When a setup script fails, pi-boat offers to let the agent repair it in the VM, instead of only blocking the tools.
- pi-boat mentions `/boat init` when it creates a VM for a repository without `.pi/boat.json`.

### Changed

- `/boat` is also there in sessions without `--boat`, for `/boat init` and to say how to start a boat session.

## [0.1.1] - 2026-12-26

### Fixed

- A VM that boat reports as stopped gets no new work until `/boat retry`. Until now it could still run commands for
  minutes, without a warning. When a VM is stopped while a command runs, the result says so.
- When something in the VM kills both a command and what follows it, such as `pkill -f`, the agent is told that the
  command is lost, and `/boat status` no longer lists it.
- A pi started with `PI_SUBAGENT_CHILD=1` no longer suggests `/boat retry` when that can't help.

## [0.1.0] - 2026-12-25

### Added

- `pi --boat` runs `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `!` and `!!` in a boat VM, at the same
  path as your checkout. What is committed on your branch is uploaded; uncommitted changes are not.
- Code is only uploaded to a VM that boat reports as unmonitored and, where it says, private.
- Before anything is uploaded or a VM is created, pi-boat shows what it will send and asks. In this dialog, the one
  of `/boat rm` and the one before an unsigned delivery, Enter takes the safe choice. `--boat-yes` approves without
  asking and implies `--boat`. It doesn't approve what a project's `.pi/boat.json` asks to upload or spend
  (`skills`, `machine`, `leaseMinutes`, `maxRoundTripMs`); those are ignored unless you approved them interactively.
  The dialog says whether a VM exists and why it asks, including what changed since your last approval.
- Commands keep running through a lost connection or a sleeping laptop, and their output continues where it stopped.
  After pi was killed, the next start tells you and the agent which commands still run and which ended or were lost,
  with their log files in the VM, and `/boat status` lists them.
- One VM per repository: it is reused, resumed when stopped, and replaced when a new one is too far away. Its lease
  is extended while pi runs. When boat no longer knows the VM, pi-boat names it and the undelivered commits it
  leaves behind.
- `.pi/boat.json` and `<agentDir>/boat.json` set the machine size, lease, round trip limit, setup script, uploaded
  skills and blocked tools.
- `/boat status`, which never starts or resumes a VM, and `/boat retry`.
- Without a UI (`pi -p`), the progress of preparing the VM is written to stderr.
- `/boat deliver` brings the commits made in the VM to `boat/<branch>`. It shows them first, with their complete
  messages and diffs on request, re-creates them under your git identity, signs them as your git config says and
  verifies each one. With `commit.gpgsign=false` and a key configured, it asks. It never merges or pushes, and
  offers to fast-forward your branch when that is possible. After that the VM goes on from the delivered commits;
  uncommitted work in the VM stays.
- The VM's commits are collected when a session ends, and `/boat status` says how many wait for delivery, what
  `boat/<branch>` has that your branch doesn't, and how many of your commits are not uploaded yet.
- `/boat rm` deletes the VM. It asks first when something would be lost: running commands, uncommitted files, other
  branches, a detached `HEAD`, stashes, undelivered commits, or a VM, or its running commands, that it can't check.
  It forgets the VM only after boat confirms that it is gone. A `pi -p` run exits with 1 when `/boat rm` or
  `/boat deliver` refuses because it would need to ask.
- A boat session stays one when resumed without `--boat`, and so do the sessions started from it with `/new` or
  fork.
- `pi --boat "prompt"` sends the prompt, although pi reads it as the value of `--boat` and drops it.
- Text that comes from the VM or the repository is shown with control characters written out, so it can't steer your
  terminal. Names in `skills` and `exclude` are restricted to letters, digits, `_`, `.`, `:`, `-` and `*`.
- With `pi-subagents`, children run in the same VM. Launch options and subagent tools that would run commands or
  write files on your machine are blocked.
- A pi that has `PI_SUBAGENT_CHILD=1` in its environment only uses a VM that another session prepared, and says so.
- When boat reports a VM as stopped, `/boat status` and the error of a followed command say that commands may still
  be running in it.
- Requires pi 1.11.0 or newer.
