// `/boat rm`: delete the repository's VM, after saying what would be lost with it.
import { rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Binding, boatDir, isBinding, removeRecord } from "./binding.ts";
import { BoatGoneError } from "./boat-cli.ts";
import { say } from "./commands.ts";
import { printable, tipRef } from "./commits.ts";
import { removeMap, undelivered } from "./deliver.ts";
import { git } from "./repo.ts";
import type { BoatSession, LiveVm } from "./session.ts";
import { collect } from "./vm-commits.ts";

const GONE_TIMEOUT_MS = 30_000;
const GONE_POLL_MS = 2_000;
const LISTED = 20;

/** Print what the VM's repository holds beyond its branch, as JSON. */
const INSPECT = `import json, subprocess, sys
repo, branch, base = sys.argv[1:4]
own = "refs/heads/" + branch

def run(cwd, *args):
    return subprocess.run(["git", "-C", cwd, *args], capture_output=True)

def git(cwd, *args):
    done = run(cwd, *args)
    if done.returncode:
        sys.exit(done.stderr.decode("utf-8", "replace"))
    return done.stdout.decode("utf-8", "replace")

def commit(cwd, ref):
    return run(cwd, "rev-parse", "-q", "--verify", ref + "^{commit}").returncode == 0

uploaded = [ref for ref in (base, own) if commit(repo, ref)]

def beyond(cwd, ref):
    return int(git(cwd, "rev-list", "--count", ref, "--not", *uploaded)) if commit(cwd, ref) else 0

dirty, commits = [], []
worktrees = [line[9:] for line in git(repo, "worktree", "list", "--porcelain").splitlines() if line.startswith("worktree ")]
for index, tree in enumerate(worktrees):
    if run(tree, "rev-parse", "--is-inside-work-tree").returncode:
        continue
    prefix = "" if index == 0 else tree + "/"
    status = git(tree, "status", "--porcelain", "--untracked-files=all")
    dirty += [line[:3] + prefix + line[3:] for line in status.splitlines()]
    if run(tree, "symbolic-ref", "-q", "HEAD").returncode and beyond(tree, "HEAD"):
        commits.append(["a detached HEAD" + (" in " + tree if index else ""), beyond(tree, "HEAD")])
for ref in git(repo, "for-each-ref", "--format=%(refname)").splitlines():
    if ref == own or ref == "refs/stash" or ref.startswith(("refs/remotes/", "refs/boat/")):
        continue
    if beyond(repo, ref):
        commits.append([ref, beyond(repo, ref)])
stashes = len(git(repo, "stash", "list").splitlines())
print(json.dumps({"dirty": dirty, "commits": commits, "stashes": stashes}))
`;

interface Inspection {
	dirty: string[];
	commits: [string, number][];
	stashes: number;
}

const listed = (items: readonly string[]) => [
	...items.slice(0, LISTED).map((item) => `    ${printable(item)}`),
	...(items.length > LISTED ? [`    and ${items.length - LISTED} more`] : []),
];

/** What only the VM has. Collects its commits on the way, so that they are safe on the host. */
async function lossesInVm(session: BoatSession, { link, binding }: LiveVm): Promise<string[]> {
	const { repoPath, branch, baseCommit, vmId } = binding;
	const losses: string[] = [];
	// A VM whose supervisor can't answer may still be running commands.
	const jobs = await link.jobs.running().catch((error: Error) => {
		losses.push(`Running commands could not be checked: ${printable(error.message)}`);
		return [];
	});
	if (jobs.length > 0) losses.push("Running commands:", ...listed(jobs));
	await session
		.locked(repoPath, () => collect(link, binding))
		.catch((error: Error) => losses.push(`The VM's commits could not be collected: ${printable(error.message)}`));
	const result = await link.run(["python3", "-c", INSPECT, repoPath, branch, baseCommit]);
	if (result.exitCode !== 0) {
		losses.push(`The repository in VM ${vmId} could not be checked: ${printable(result.stderr.trim())}`);
		return losses;
	}
	const { dirty, commits, stashes } = JSON.parse(result.stdout.toString("utf8")) as Inspection;
	if (dirty.length > 0) losses.push("Uncommitted files:", ...listed(dirty));
	if (commits.length > 0) {
		losses.push("Commits that are not on the uploaded branch:", ...listed(commits.map(([ref, count]) => `${count} on ${ref}`)));
	}
	if (stashes > 0) losses.push(`Stashed changes: ${stashes}`);
	return losses;
}

async function collectedButOpen(binding: Binding): Promise<string[]> {
	const { repoPath, vmId, baseCommit } = binding;
	const tip = await git(repoPath, ["rev-parse", "--verify", "-q", tipRef(vmId)]).then(
		(out) => out.trim(),
		() => undefined,
	);
	return tip === undefined ? [] : undelivered(repoPath, vmId, baseCommit, tip);
}

/** True once boat says it does not know the VM any more. */
async function confirmedGone(session: BoatSession, vmId: string): Promise<boolean> {
	for (const deadline = Date.now() + GONE_TIMEOUT_MS; ; await delay(GONE_POLL_MS)) {
		try {
			await session.cli.info(vmId);
		} catch (error) {
			if (error instanceof BoatGoneError) return true;
			throw error;
		}
		if (Date.now() > deadline) return false;
	}
}

export async function remove(session: BoatSession, ctx: ExtensionContext): Promise<void> {
	await session.settled();
	const { repoPath, record } = await session.record();
	if (!record) {
		say(ctx, "There is no boat VM for this repository.");
		return;
	}
	const { vmId } = record;
	const exists = await session.cli.info(vmId).then(
		() => true,
		(error: Error) => !(error instanceof BoatGoneError),
	);
	let losses: string[] = [];
	// A VM that never finished its preparation ran nothing of the agent's.
	if (exists && isBinding(record)) {
		losses = await session
			.withVm((vm) => lossesInVm(session, vm))
			.catch((error: Error) => [`The VM can't be reached, so nothing in it could be checked: ${printable(error.message)}`]);
	}
	const open = isBinding(record) ? await collectedButOpen(record) : [];
	if (open.length > 0) {
		losses.push(`Commits that were collected but not delivered (they stay in ${tipRef(vmId)}):`, ...listed(open));
	}
	if (exists && losses.length > 0) {
		const lost = losses.join("\n");
		if (!ctx.hasUI) {
			say(ctx, `pi-boat: VM ${vmId} was not removed, this would be lost:\n${lost}\nRun /boat rm in pi to confirm it.`, "error");
			return;
		}
		const choice = await ctx.ui.select(`Remove VM ${vmId}? This would be lost:\n${lost}`, ["Keep the VM", "Remove the VM"]);
		if (choice !== "Remove the VM") {
			say(ctx, "The VM was not removed.");
			return;
		}
	}

	// Before deleting: nothing may run in the VM or renew its lease from here on.
	await session.discard("the VM is being removed");
	const removed = await session.locked(repoPath, async () => {
		if (exists) {
			const refused = await session.cli.delete(vmId).then(
				() => undefined,
				(error: Error) => error,
			);
			const gone = await confirmedGone(session, vmId).catch(() => false);
			if (!gone) {
				say(
					ctx,
					`pi-boat: boat did not confirm that VM ${vmId} is gone${refused ? ` (${refused.message})` : ""}. ` +
						`It may still exist and cost money: check with \`boat info ${vmId}\` and run /boat rm again.`,
					"error",
				);
				return false;
			}
		}
		await removeRecord(session.agentDir, repoPath);
		await rm(path.join(boatDir(session.agentDir), "known_hosts", vmId), { force: true });
		if (open.length === 0) {
			await git(repoPath, ["update-ref", "-d", tipRef(vmId)]);
			await removeMap(repoPath, vmId);
		}
		const kept = open.length > 0 ? ` The undelivered commits stay in ${tipRef(vmId)}.` : "";
		say(ctx, `VM ${vmId} ${exists ? "was removed" : "no longer existed; its record was removed"}.${kept}`);
		return true;
	});
	await session.discard(removed ? "the VM was removed with /boat rm" : "the removal of the VM is unconfirmed");
}
