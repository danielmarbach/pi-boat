# Approach

Why pi-boat works the way it does, what was measured, and what was rejected. Measurements are from December 2026 with
pi 1.11.0 and boat CLI 1.0.200.

## pi on the host, tools in the VM

**Decision:** pi runs on your machine. Its file and shell tools and your `!` commands run in a boat VM over SSH, through
[`pi-env`](https://www.npmjs.com/package/@earendil-works/pi-env).

**Why:** the session, the model logins and the MCP servers never have to leave your machine, and heavy builds don't run
on it.

**Rejected:**

- **pi inside the VM.** Session files and model or MCP credentials, or a proxy for them, would have to live there.
- **Pi Durable as the harness.** It makes sessions survive a crash. It isn't the pi coding agent and doesn't load its
  extensions. Running tools remotely comes from `pi-env`, which works without it.
- **One SSH connection per command**, as in pi's `ssh.ts` example. It added about 310 ms per command where `pi-env` added
  11 ms, and cancelling left the remote process running.
- **Forwarding the environment**, as in pi's Gondolin example. pi hands its whole environment to the shell tool, API keys and
  the session path included. pi-boat drops it.

## An extension that fails closed

**Decision:** `pi --boat` turns it on, as does `--boat-yes`. Without either, the installed extension changes nothing.

Every way of falling back to local tools has to end in an error:

| Situation | Result |
|---|---|
| The extension is not installed, or its entry file is broken at startup | pi doesn't know `--boat` and exits |
| The rest of the extension is broken at startup | The entry file blocks the tools |
| The VM can't be prepared | The tools are blocked |
| Another package provides a tool of the same name | The call is blocked, and the message names the package |
| `/reload` after a broken update | The tools are blocked. A small entry file sets up the block before it loads anything else |
| A boat session is resumed without the flag | The session is recognised and uses the VM |
| `/new` or fork in such a session | The new session is a boat session too |

A boat session is recognised by an entry in the session. pi writes a session file only once the model has answered, so
the entry isn't always readable for the session before. pi-boat therefore also leaves an empty `<session file>.boat`
next to each boat session.

**What's left:** if the entry file itself breaks and you run `/reload`, pi's local tools come back. Restart pi after an
update that reports an extension error.

**Rejected:** a separate launcher that prepares the VM and then starts pi. It isn't needed for these cases, and resuming its
sessions with plain `pi` would use the local tools.

## Commands are jobs

**Decision:** every command runs as its own job in the VM and writes to a file. pi follows the file.

**Why:** `pi-env` stops running commands 30 seconds after the connection goes silent. With jobs, a command survives a
sleeping laptop or a lost network, and pi continues from the last byte it read.

That holds while pi lives. A job also outlives a killed pi, but the call that waited for it is gone. So each job keeps its
command, and the VM keeps track of which ends were received. The next start lists the rest to the user and puts the list
in front of the model with its next request, without starting a turn. An ended job counts as read only once a request
carried it. Following such a job again was left out: its tool call no longer exists, and its log is a file the agent can
read.

**Limits:** the VM stops when its lease runs out (two hours by default) and takes running commands with it. If pi itself has to
keep working while your laptop is closed, run pi on a machine that stays on.

## Code travels as git bundles

**Decision:** your committed code goes to the VM, and the agent's commits come back, as git bundles over the existing connection.

**Why:** the VM needs no GitHub access, and neither side runs git's network protocol against the other. What comes back is
unpacked in a separate repository first. Your repository then fetches it from there and checks every object. It takes only
the one branch, under `refs/boat/`.

The VM uses the same absolute path as your checkout, so paths in prompts, skills and tool results are valid on both sides.

## Commits are signed on the host

**Decision:** the agent commits unsigned. `deliver` shows you the commits, recreates them with your identity, signs them, and
verifies the signature, the file tree and the message.

**Rejected:** forwarding an SSH agent. In a test, the VM used a forwarded agent to sign a commit its owner had never seen,
and it passed `git verify-commit` on the host.

Delivery takes a straight line of commits on top of the uploaded one. Merges, rewritten histories and messages that aren't
UTF-8 are refused, because re-creating them would change what they are. The result goes to `boat/<branch>`. Your branch is
only fast-forwarded, and only when you say so. Nothing is merged or pushed.

**Consequence:** the delivered commits have different hashes from the ones in the VM. A delivered commit has the same files
as the VM's commit, so once your branch has it, pi-boat moves the VM's branch to it. That changes neither the files nor the
index in the VM, and uncommitted work stays. It happens after a fast-forward, or at the next start after you merged
`boat/<branch>` yourself. It doesn't work after a rebase or a cherry-pick.

## What this doesn't protect

- **Your MCP servers keep their powers.** Their credentials stay on the host, but text from the VM reaches the model, and the
  model can call them. Exclude the servers and tools a session doesn't need.
- **Other extensions run on your machine.** pi-boat replaces the built-in tools and blocks known tools that run code locally. It
  can't know what every extension does.
- **Your code is on boat** until the VM is deleted. boat takes snapshots of the disk. pi-boat turns off boat's command history.
- **Outbound traffic isn't limited.** Code in the VM can reach the internet. boat's network policies need a higher plan.
- **pi's own interface reads the host.** `@file` completion and the branch in the footer show your local checkout.

The [README](../README.md#security-limits) lists these limits in full.

## Where VMs run

boat selects the region, and VMs can start in Europe or Japan. Of seven VMs created from Europe, six had a round trip of 9 to
38 ms and one had 222 ms. Resuming a stopped VM once moved it from one to the other.

pi-boat measures the round trip before it uploads anything and replaces a distant new VM, at most three times. It can't
move a VM that already holds work. A short round trip is a hint about the location, not proof of it.

## Measurements

Added time per command, 41 logged read-only commands, compared with running them locally:

| | Median | 95th percentile |
|---|---|---|
| Plain `pi-env`, 15 ms round trip | 11 ms | 16 ms |
| As a job, 15 ms round trip | 25 ms | 34 ms |
| As a job, 222 ms round trip | 242 ms | 257 ms |

These come from the prototype. A .NET solution with 331 tests, on boat's 4 vCPU `default` machine and a 14-core laptop:

| | boat | Laptop |
|---|---|---|
| Clean build | 12 s | 4 s |
| All test projects | 258 s | 254 s |

CPU-bound work is slower on a small VM. Tests that mostly wait aren't.

## Environments stay portable

**Decision:** no pi-boat format for toolchains. A setup script, version files such as `global.json` or `package-lock.json`, and a
Compose file work on any Linux machine.

**Why:** boat builds no custom images, and most projects already pin their tools in files that CI uses too. If you prefer Nix,
mise or a dev container, call it from the setup script.

**Writing the setup:** `/boat init` comes before the first VM, so it runs on your machine and only reads. A second pi with your
model gets pi's four reading tools and one tool to hand over its proposal; pi-boat itself shows and writes the files. The
repository can be somebody else's and try to misuse the agent: what it reads could end up in the script, and with it in
the VM. So it reads a temporary copy of the committed files without symbolic links, and an extension blocks every other
path and tool. A script that nobody has run can fail, so a failed setup can be repaired by the agent in the VM, where it
may run things.
