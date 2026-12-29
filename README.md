# pi-boat

pi-boat is an extension for [pi](https://pi.dev), the coding agent. With it, pi stays on your machine, and the
commands it runs happen in a disposable Linux VM at [boat](https://boat.dev).

It is for people who want an agent to build, test and run code without giving it their own machine, and who don't want
to copy their model logins or their session to a server.

- `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`, `!` and `!!` run in the VM.
- Your committed code is uploaded to the VM, at the same path as on your machine.
- The agent commits in the VM. You get the commits back, signed by you, when you ask for them.
- If something goes wrong, the tools are blocked. They don't fall back to your machine.

The reasons behind the design are in [docs/approach.md](docs/approach.md). Read [Security limits](#security-limits)
before you rely on it.

## Requirements

On your machine (macOS or Linux; Windows is not supported):

- pi 1.11.0 or newer
- Node.js 22.19 or newer, as pi itself
- git 2.34 or newer
- OpenSSH (`ssh` and `ssh-keygen`)
- the `boat` CLI, signed in, and a boat account

In the VM, pi-boat needs `git`, `python3` and `rg`. boat's VM image has them.

To set up boat:

```sh
curl -fsSL https://boat.dev/install | sh
boat login
```

## Install

```sh
pi install npm:@danielmarbach/pi-boat
# or
pi install git:github.com/danielmarbach/pi-boat
```

## Quick start

```sh
cd ~/code/my-project     # a git repository with at least one commit, on a branch
pi
```

```
/boat init               # once per repository: the agent proposes a setup for the VM
```

Look at the files it proposes, let pi-boat write and commit them, and quit pi. Then:

```sh
pi --boat
```

Confirm the upload, wait for the VM, and work as usual. Ask the agent to commit its work. Then:

```
/boat deliver            # get the commits back, signed
/boat rm                 # delete the VM when you are done with this repository
```

Without `--boat` or `--boat-yes` your session stays a normal one: the extension only adds `/boat init`.

A prompt can go on the command line. Put `--boat` last:

```sh
pi "fix the failing test" --boat
```

If you write `pi --boat "fix the failing test"`, pi reads the prompt as the value of `--boat` and drops it. pi-boat
notices, tells you, and sends it anyway.

## What happens on the first start

1. pi-boat checks the repository: it has a commit, a branch is checked out, it isn't a shallow clone and it isn't in a
   temporary folder.
2. It reads the configuration.
3. It shows what it is about to do and asks, with Cancel preselected. It says whether this repository already has a VM
   and why it asks: nothing was approved yet, the VM was started with `--boat-yes` so far, or which parts changed since
   you last approved. It lists the repository and branch, the remote, the machine size, the lease, the
   round trip limit, the setup script, the skills it uploads with their number of files and size, and the tools it
   blocks. It also says when you have uncommitted changes, which are not uploaded. It asks again when the configuration,
   the setup script or the content of an uploaded skill changes. Without a UI (`pi -p`), add `--boat-yes`.
4. It creates a VM named `pi-boat-<folder>-<hash>`, without your account's environment variables and without boat's
   monitoring. It uploads nothing unless boat confirms that monitoring is off and, where boat says, that the VM is
   private.
5. It creates an SSH key of its own, authorizes it in the VM and pins the VM's host key.
6. It measures the round trip. A new VM that is too far away is replaced, at most three times.
7. It uploads your current branch, and the tags merged into it, as a git bundle.
8. It uploads the selected skills and runs your setup script.

Tools wait until this is done. The footer shows the progress; without a UI it is written to stderr. If it fails, the tools stay blocked and
`/boat retry` tries again.

The next time you start in this repository, pi-boat uses the same VM. A stopped VM is resumed. New commits of yours are
uploaded, if the VM's branch can be fast-forwarded to them.

A session started with `--boat` stays a boat session: resuming it, `/new` and fork use the VM too.

## Commands

| Command | What it does |
|---|---|
| `/boat` or `/boat status` | The VM, its state, the uploaded commit, how many commits wait for delivery, what `boat/<branch>` has that your branch doesn't, what of your branch is not uploaded yet, and the commands that still run in the VM or ended unseen. It never resumes a stopped VM |
| `/boat retry` | Prepare or reconnect again, for instance after the VM was stopped |
| `/boat init [notes]` | Prepare the repository: the agent proposes a setup script. Works without a VM, in a normal session |
| `/boat deliver` | Get the VM's commits back |
| `/boat rm` | Delete the VM |

| Flag | What it does |
|---|---|
| `--boat` | Use a boat VM |
| `--boat-yes` | Don't ask before uploading. Implies `--boat` |

## Configuration

Two files, both optional:

- `.pi/boat.json` in the repository. It is read only if pi trusts the project.
- `~/.pi/agent/boat.json` for your own defaults. If you set `PI_CODING_AGENT_DIR`, it is in that folder.

```json
{
	"machine": "default",
	"leaseMinutes": 120,
	"maxRoundTripMs": 60,
	"setup": ".boat/setup.sh",
	"skills": ["my-skill", "dotnet-*"],
	"exclude": ["mcp__someserver__*"]
}
```

| Key | Default | Meaning |
|---|---|---|
| `machine` | `default` | VM size: `small`, `default`, `large` or `xlarge` |
| `leaseMinutes` | `120` | The VM stops this long after pi last extended its lease. 15 to 43200; your boat plan may allow less |
| `maxRoundTripMs` | `60` | A new VM with a longer round trip is replaced |
| `setup` | none | Setup script, relative to the repository. It must be committed. Only in `.pi/boat.json` |
| `skills` | none | Names of skills to upload. `*` matches any text |
| `exclude` | see below | Tools to block, by name. `*` matches any text |

The project's value wins for single values. `skills` and `exclude` are the two lists added together. `ctx_execute`,
`ctx_batch`, `ctx_index` and `ctx_upgrade` are always blocked, because they run code on your machine. Unknown keys are
errors. Names in `skills` and `exclude` are made of letters, digits, `_`, `.`, `:`, `-` and `*`; `setup` has no control
characters.

A project can ask for `skills` of yours, a `machine`, a `leaseMinutes` and a `maxRoundTripMs`, and you see all of them
before you approve. `--boat-yes` approves without showing anything, so it ignores these four from `.pi/boat.json` and
says so, unless you approved exactly this configuration interactively before. Your own `boat.json` still applies, as do
the project's `setup` and `exclude`.

## Setting up the VM

The VM starts as a plain Ubuntu machine with common tools. Your setup script adds what your project needs. It runs in
the repository root as a user with passwordless `sudo`. It runs again when its content changes or the VM is new, so make
it safe to run twice. None of your environment variables reach it.

### Let the agent write it

```
/boat init
/boat init the integration tests need SQL Server
```

Run it in a normal `pi` session, before there is a VM. A second pi with your current model reads the repository, without
your conversation, and proposes `.boat/setup.sh` and, if the tests need services, `.boat/compose.yaml`. It runs on your
machine, but its tools only read a temporary copy of the committed files: it can't run commands, write, or see ignored
files such as `.env`. Symbolic links and files over 1 MB are left out. Your other pi extensions are loaded, because your model can come from one. Esc cancels it.

You see its report and the files before anything is written. pi-boat then writes them, adds `setup` to `.pi/boat.json`,
and commits them if you want. It tells you when the boat CLI is missing or not signed in.

Nothing has run at that point. The first `pi --boat` runs the script. When a setup script fails, pi-boat asks whether the
agent may repair it in the VM. If you agree, the agent fixes the script, tests it with the project's build and tests, and
commits it; get the fix with `/boat deliver`. Otherwise the tools stay blocked. Without a UI they always do.

In a boat session, `/boat init` opens a new session in which the agent writes the setup in the VM and tests it thoroughly:
twice in a clean Ubuntu container, then with the project's build and tests. That takes longer. `/resume` brings you back to
the session before.

The agent is told to only suggest a larger machine, uploaded skills and blocked tools, and never to invent secrets.

### Write it yourself

An example for a repository with .NET and TypeScript and a message broker for integration tests.

`.pi/boat.json`:

```json
{ "machine": "large", "setup": ".boat/setup.sh" }
```

`.boat/setup.sh`:

```bash
#!/usr/bin/env bash
# Works on any Ubuntu 24.04 machine with sudo. Safe to run again.
set -euo pipefail

# The .NET SDK that global.json names, and the runtime for net8.0 projects.
export DOTNET_ROOT="$HOME/.dotnet" PATH="$HOME/.dotnet:$PATH"
curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh
bash /tmp/dotnet-install.sh --jsonfile global.json --install-dir "$DOTNET_ROOT"
bash /tmp/dotnet-install.sh --channel 8.0 --runtime dotnet --install-dir "$DOTNET_ROOT"
# Each command of the agent is a new shell, so put dotnet on every PATH.
sudo ln -sf "$DOTNET_ROOT/dotnet" /usr/local/bin/dotnet
# A built program, such as a test host, doesn't look on the PATH but where the machine registers .NET.
case "$(uname -m)" in aarch64) arch=arm64 ;; *) arch=x64 ;; esac
sudo mkdir -p /etc/dotnet
echo "$DOTNET_ROOT" | sudo tee "/etc/dotnet/install_location_$arch" >/dev/null

# TypeScript. Node is already on boat's image.
if [ -f package-lock.json ]; then npm ci; fi

# Emulators. Docker is on boat's image.
if [ -f .boat/compose.yaml ]; then
  until docker info >/dev/null 2>&1; do sleep 1; done
  docker compose -f .boat/compose.yaml up -d --wait
fi

dotnet restore
```

`.boat/compose.yaml`:

```yaml
services:
  rabbitmq:
    image: rabbitmq:4-management
    restart: unless-stopped
    ports: ["127.0.0.1:5672:5672", "127.0.0.1:15672:15672"]
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "-q", "check_port_connectivity"]
      interval: 5s
      timeout: 10s
      retries: 12
```

Commit all three files. Version files such as `global.json` and `package-lock.json` keep the VM and your CI on the same
tools.

## Getting work back

The agent commits in the VM, on the branch you uploaded, without a signature. pi-boat collects these commits when a
session ends, and when you run `/boat status` (only from a running VM), `/boat deliver` or `/boat rm`. Collected commits are in
`refs/boat/<vm id>/tip`. No branch of yours changes.

`/boat deliver`:

1. Shows the commits and which files they change. It warns about changes in `.pi/`, `.github/`, `.husky/`,
   `.githooks/`, `.gitattributes`, `.gitmodules` and your hooks folder, which can make your machine run something. A commit whose message goes on
   after its first line is marked, and you can look at every commit with its complete message and its diff. Read them:
   you sign the messages too, including any `Signed-off-by` or `Reviewed-by` line in them.
2. Creates each commit again on your machine. The message, the files and the author date stay the same. Author and
   committer are you.
3. Signs and verifies each commit.
4. Puts them on the branch `boat/<branch>`.
5. Offers to fast-forward your branch, if it is checked out, clean and has no commits of its own.

It never merges and never pushes. The delivered commits have other hashes than the ones in the VM. It asks before it
signs, so it needs pi's UI; it doesn't work with `pi -p`, which then exits with a failure.

After a fast-forward, the VM's branch moves to the delivered commits, so the agent can go on. Uncommitted changes in the
VM stay. If you don't fast-forward, take `boat/<branch>` later with `git merge`. At the next start, pi-boat sees that
your branch has the commits and moves the VM along. Don't rebase or cherry-pick them: pi-boat then can't tell that they
are the same work.

Only a straight line of commits on top of the uploaded one is delivered. Merge commits, rewritten history and commit
messages that aren't UTF-8 are refused. Ask the agent to fix the history, or take it from `refs/boat/<vm id>/tip`
yourself.

### Signing

pi-boat follows your git config. It signs if `commit.gpgsign` is `true`, or if `commit.gpgsign` is unset and
`user.signingkey` is set (or, for SSH signing, `gpg.ssh.defaultKeyCommand`). If `commit.gpgsign` is `false` although a
key is configured, it asks whether to sign. Without a key it asks before it delivers unsigned. Cancel is preselected in
both questions. If signing fails, nothing is delivered.

SSH signing, for example:

```sh
git config --global gpg.format ssh
git config --global user.signingkey ~/.ssh/id_ed25519.pub
```

If your key has a passphrase, load it into your SSH or GPG agent first. A prompt on the terminal would collide with
pi's screen. You don't need `gpg.ssh.allowedSignersFile` for delivery: pi-boat checks against your own key.

## Disconnects, sleep and the lease

A command in the VM doesn't depend on your connection. While pi runs: if the network drops or your laptop sleeps, the
command keeps running, pi shows that it is reconnecting, and the output continues where it stopped. A command is never
started a second time when pi-boat doesn't know whether it started.

If pi itself is killed or crashes, its commands keep running in the VM, but nothing follows them any more: their output
and exit code don't come back to the session by themselves. At the next start pi-boat tells you and the agent which
commands still run and which ended or were lost meanwhile, each with its log file in the VM. It doesn't follow them
again. `/boat status` lists them too, until the agent was told how they ended. The list can contain the last command
before a crash although the agent saw its result, and commands of a second pi in the same repository. Logs are removed
from the VM a day after they count as read.

The VM itself has a lease. While pi runs, pi-boat extends it every ten minutes by `leaseMinutes`. When nobody extends it,
boat stops the VM: running commands end, the disk stays. After you quit pi, the VM keeps running until the lease runs
out. After a long sleep or a stop, run `/boat retry`, or start pi again.

### Working while the laptop is closed

pi runs on your machine. When the laptop sleeps, the agent stops thinking. A command that is already running in the VM
goes on until it finishes or the lease runs out. If the agent itself has to keep working, run pi on a machine that stays
on, and use pi-boat there.

## What is where

Stays on your machine:

- pi, your sessions, your model logins, your MCP servers and their credentials
- your signing key; no SSH agent is forwarded
- your checkout; only a delivery or a fast-forward you confirmed changes it
- uncommitted changes, and files git ignores
- pi-boat's own data: `~/.pi/agent/boat/` (its SSH key, the VM's host key, which VM belongs to which repository,
  approvals), `.git/pi-boat/` (which commit was delivered as which) and the `refs/boat/` refs

Goes to boat:

- the history of your current branch and its merged tags
- the folders of the skills you selected
- the setup script, and everything commands read, write and download in the VM
- the VM's name, which contains the folder name of the repository
- the absolute paths of your checkout and of the selected skills, which the VM uses too; they usually contain your user
  name

It stays on the VM's disk and in boat's snapshots until you delete the VM.

## Security limits

pi-boat keeps the agent's commands off your machine. It is not a complete sandbox around pi.

- **The protection is the extension.** If you uninstall pi-boat, or its entry file fails to load, pi's local tools
  work, also in a resumed boat session. Restart pi after an update that reports an extension error.
- **Your MCP servers keep their powers.** Text from the VM reaches the model, and the model can call them. Block what a
  session doesn't need with `exclude`, such as `mcp__someserver__*`.
- **Other extensions run on your machine.** pi-boat replaces the built-in tools and blocks known tools that run code
  locally. It can't know what every extension does. An extension loaded before pi-boat that handles `!` takes it over,
  and pi-boat doesn't notice.
- **`.pi/boat.json` applies without a trust question** if it is the only pi file in the repository, because pi doesn't
  ask about it. The approval dialog shows what it asks for, including skills of yours to upload. `--boat-yes` ignores
  what it asks to upload or spend, but still uploads the repository and runs its setup script in the VM.
- **What the VM says is only text.** pi-boat shows messages, errors and dialogs with control characters written out
  (`<U+001B>`), so output of the VM or a file of the repository can't steer your terminal.
- **Outbound traffic isn't limited.** Code in the VM can reach the internet, and so send your code anywhere.
- **pi's own interface reads your machine.** `@file` completion and the branch in the footer show your local checkout.
  `write` and `edit` resolve the path on your machine (the path only, no content). The output of a long `!` command is
  also kept in a temporary file on your machine, and the path pi shows for it is one the model can't read.
- **Delivered files are checked out by your git.** Hooks are off, but filters you configured (such as Git LFS) run on
  a fast-forward. Read the warnings and the diff before you confirm.

## With pi-subagents

Children run in the same VM. Launch options and subagent tools that can run commands or write files on your machine are
blocked: among them `worktree`, `output`, `acceptance`, `gate`, a `cwd` outside the repository, workflows, schedules and
resume. The error names the field.

Known holes:

- Agents whose definition has a default such as `output: context.md` (for instance scout and researcher) make
  pi-subagents write that file into your local checkout. Launch them with `output: false`.
- The `watchdog_diff` tool of a child shows your machine's diff, not the VM's.
- The `skill` launch option loads skill files of your machine.
- The slash commands of pi-subagents (`/run` and so on) can't be blocked. If pi-boat failed to load or to register with
  pi-subagents, they run children on your machine. Don't use them when pi-boat reports an error.

## With MCP servers, search packages and skills

**Extensions that set a timeout.** Another extension can put a default timeout on the agent's `bash` calls, and then
pi-boat stops the command in the VM when it passes. For a long command, ask the agent for an explicit `timeout`, or run
it yourself with `!`.

**MCP servers** run on your machine, as always. Their tools work in a boat session unless you `exclude` them. A server
that reads your files reads your local files, not the VM's.

**Codemode** works: the tool calls it makes are checked like all others.

**Packages that replace `grep`, `bash` or another of these tools** would run on your machine, so their calls are blocked,
and the message names the package.

[pi-tgrep](https://github.com/danielmarbach/pi-tgrep) steps aside automatically in a boat session. pi-boat announces on
`pi.events` that the tools run elsewhere: it emits `pi:tools-remote` with `{ active: true, source: "pi-boat" }` when the
session starts, and `{ active: false, source: "pi-boat" }` when it ends. pi-tgrep then registers no `grep` tool, starts
no server or index for your checkout, and leaves shell grep commands unchanged. Other extensions that run the tools
remotely can emit the same event. `PI_TGREP_DISABLED=1` is no longer needed with `pi --boat`.

**Skills.** pi loads them from your machine as usual, and the model can read each loaded `SKILL.md`. Scripts and other
files of a skill are only available if the skill is listed in `skills`: its folder is then copied to the same path in
the VM. Links that lead out of the folder are skipped. Skills inside the repository come with the repository, so commit
them. A file you delete from a skill on your machine stays in the VM's copy.

## Costs and cleaning up

boat bills the time a VM runs. A stopped VM costs no VM time and keeps its disk for at least 14 days. `boat limits`
shows your limits and what is left.

- Quitting pi does not stop the VM. It stops when the lease runs out.
- To stop it now: `boat stop <id>` (the id is in `/boat status`). The next start resumes it.
- To delete it: `/boat rm`. There is one VM per repository, so do this in each repository you are done with.
- `boat list --all` shows your VMs. Without `--all`, stopped ones are missing.

`/boat rm` asks first, with keeping the VM preselected, when something would be lost: running commands, uncommitted files, commits on other branches or
on a detached HEAD, stashes, commits you didn't deliver, or a VM it can't check, also when only the running commands
can't be listed. A stopped VM is resumed for the check.
Ignored files and files outside the repository are not listed. Without a UI it only deletes a VM with nothing to lose;
otherwise `pi -p` exits with a failure.
It forgets the VM only after boat confirms it is gone. Commits you didn't deliver stay in `refs/boat/<vm id>/tip`.

## Troubleshooting

`pi-boat is not ready: <reason> (/boat retry tries again)` carries the reason. Fix it and run `/boat retry`.

| Message | What to do |
|---|---|
| `Unknown option: --boat` | The extension isn't installed or didn't load |
| `pi-boat failed to load, and nothing runs on your machine instead` | Read the reason after it; reinstall or update pi-boat and restart pi |
| `Uploading this repository needs your approval` | Run `pi --boat` interactively once, or add `--boat-yes` |
| `Not approved: no VM was created and nothing was uploaded` | `/boat retry` asks again |
| `Not a git repository`, `The repository has no commit yet`, `HEAD is detached` | Start pi in a repository with a commit, on a branch |
| `The repository is a shallow clone` | `git fetch --unshallow` |
| `The checkout is in a temporary folder` | Move the repository; a VM loses such folders when it stops |
| `which is not below the checkout's real path` | Start pi from the real path, not through a link |
| `The setup script ... is not a committed file` | Commit the script |
| `The setup script ... failed with exit code` | The output follows. Let the agent repair it when pi-boat asks, or fix it, commit, `/boat retry` |
| `not signed in, or your session expired` | `boat login` |
| `boat new: ...` | boat refused to create a VM, for instance because of a limit of your plan. `boat limits` |
| `boat ... could not be run` | Install the `boat` CLI and put it on your `PATH` |
| `No boat VM has been prepared for ... This pi was started from a pi-subagents child (PI_SUBAGENT_CHILD=1)` | Start `pi --boat` from a normal terminal, or with `env -u PI_SUBAGENT_CHILD`. A pi with this variable only uses a VM that another session prepared |
| `VM bx_... is stopped, so nothing was run` or `VM bx_... is stopped. Run /boat retry.` | `/boat retry` resumes it |
| `VM bx_... is stopped. It was stopped while this ran` | The command ended, but its work may be lost. `/boat retry`, then check |
| `VM bx_... is stopped, as boat reports it. The command may still be running there` | boat can report this before the machine is down. Don't rely on what the command did; `/boat retry`, then check |
| `boat does not know the VM ... of this repository` | It was deleted, or boat is signed in to another account. In the second case the old VM still exists there: delete it with `boat delete <id>` from that account. Commits you didn't deliver stay in the ref the message names |
| `Nothing is uploaded to VM ...` | boat reports monitoring on, or a VM others in your organization can use. `/boat rm`, then check your boat settings |
| `The job is lost: ... It was not started again.` | The VM restarted or the command's supervisor died. Check what the command did before you run it again |
| `Cancellation is unconfirmed, the command may still be running` | Check in the VM with `ps`, or stop the VM |
| `The VM holds the branch ...` | Switch back to that branch, or `/boat rm` |
| `The branch ... in the VM can't be fast-forwarded to yours` | Both have new commits. `/boat deliver`, `git merge boat/<branch>`, `/boat retry` |
| `The new commits can't be applied in the VM, its checkout may have changes` | The VM has uncommitted changes in files your commits touch. Commit or stash them in the VM |
| `"grep" is provided by ..., not by pi-boat` | Remove that package or turn its tool off |
| `... is blocked in a boat session` | The tool would act on your machine |
| `boat/... is checked out` | Switch to your branch, then deliver |
| `boat/... has commits that are neither part of this delivery nor of your checkout` | Merge, rename or delete that branch |
| `is a merge`, `does not descend from`, `only UTF-8 commits are delivered` | See [Getting work back](#getting-work-back) |
| `could not be created, nothing was delivered` | Usually signing: check your key and agent |
| `Cannot read the public key of ...` | Put the public key next to the private key as `<key>.pub` |
| `boat did not confirm that VM ... is gone` | Check `boat info <id>`; run `/boat rm` again |

## Other limits

- One VM and one branch per repository. Two pi processes in the same repository share the VM's checkout.
- Submodules and Git LFS objects are not uploaded. Tags added later to commits that are already uploaded aren't either.
- After `boat stop`, a VM can go on answering for minutes. pi-boat asks boat before each tool call and `!`, and refuses
  once boat reports the VM as stopped. A command that was already running then may go on: don't rely on its work. When
  boat can't be asked, pi-boat goes on.
- Cancel and timeout stop the command and its child processes. Work it handed to a service, such as a Docker container,
  keeps running. Processes left in the background after a command ends keep running; their output is dropped.
- Output beyond 50 MB of one command is dropped, and the command keeps running. What else the VM answers, such as a
  search result, is limited to 8 MB.
- A single command argument over 128 KiB fails.
- `find` doesn't list empty folders.

## Development

```sh
npm ci
npm run typecheck
npm run test:unit          # no network, no Docker; needs git and ssh-keygen
npm run test:integration   # real pi and containers; needs Docker, ssh and ssh-keygen
npm test                   # both
```

`PI_BOAT_LIVE=1 npm run test:live` runs against a real boat VM. It costs money, uses your boat account, and deletes its
VM when it ends, fails or is interrupted. It is not part of `npm test` or CI.

See [AGENTS.md](AGENTS.md) for the rules for changes.

## License

MIT
