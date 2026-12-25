// What `/boat` does with the commits of the VM.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Binding } from "./binding.ts";
import { uploadRefusal } from "./boat-cli.ts";
import { commitsWithDiffs, diffStat, printable, readRange, riskyPaths } from "./commits.ts";
import {
	deliveryBranch,
	fastForward,
	fastForwardBlocker,
	readMap,
	recreate,
	setDeliveryBranch,
	signingSetup,
	undelivered,
	writeMap,
} from "./deliver.ts";
import { leftoverLines } from "./leftovers.ts";
import { git, isAncestor } from "./repo.ts";
import type { BoatSession, LiveVm } from "./session.ts";
import { adoptDelivered, collect } from "./vm-commits.ts";

export function say(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error" = "info"): void {
	const shown = printable(text);
	if (ctx.hasUI) ctx.ui.notify(shown, level);
	else process.stderr.write(`${shown}\n`);
}

/** Refuse what needs an answer where nobody can give one; a print run fails with it. */
export function refuse(ctx: ExtensionContext, text: string): void {
	say(ctx, text, "error");
	// pi keeps this: it sets an exit code of its own only when the model's reply failed.
	if (ctx.mode === "print" || ctx.mode === "json") process.exitCode = 1;
}

const commits = (count: number) => (count === 1 ? "1 commit" : `${count} commits`);

/** Collect, and count what is not delivered yet. */
async function collectOpen(session: BoatSession, { link, binding }: LiveVm, signal?: AbortSignal): Promise<number> {
	const { repoPath, vmId, baseCommit } = binding;
	return session.locked(
		repoPath,
		async () => {
			const tip = await collect(link, binding, signal);
			return (await undelivered(repoPath, vmId, baseCommit, tip)).length;
		},
		signal,
	);
}

const waiting = (count: number) => `${commits(count)} of the VM not delivered yet: /boat deliver`;

/** What this repository has that the branch, or the VM, doesn't have yet. */
async function hostLines({ repoPath, branch, baseCommit }: Binding, uploads: boolean): Promise<string[]> {
	// A range with a branch that doesn't exist has nothing in it.
	const count = (range: string) => git(repoPath, ["rev-list", "--count", range, "--"]).then(Number, () => 0);
	const target = deliveryBranch(branch);
	const unmerged = await count(`refs/heads/${branch}..refs/heads/${target}`);
	const unsent = await count(`${baseCommit}..refs/heads/${branch}`);
	return [
		...(unmerged > 0 ? [`${target} has ${commits(unmerged)} that ${branch} does not have: git merge ${target}`] : []),
		...(unsent > 0
			? [`${commits(unsent)} of ${branch} not uploaded yet${uploads ? ": the next start or /boat retry uploads them" : ""}`]
			: []),
	];
}

export async function statusReport(session: BoatSession): Promise<string> {
	const text = await session.status();
	const live = session.live();
	if (!live) return text;
	const host = await hostLines(live.binding, session.prepares);
	const vm = await session.runningVm();
	if (!vm) {
		const stopped = "boat does not report the VM as running, so its commits were not collected; /boat deliver resumes it.";
		return [text, stopped, ...host].join("\n");
	}
	const open = await collectOpen(session, vm).then(
		(count) => (count > 0 ? waiting(count) : "No commits waiting for delivery"),
		(error: Error) => `The VM's commits could not be collected: ${error.message}`,
	);
	const commands = await vm.link.jobs.leftovers().then(
		(jobs) =>
			jobs.length > 0
				? ["Commands in the VM that still run, or whose end pi-boat has no record of having passed on:", ...leftoverLines(jobs)]
				: [],
		(error: Error) => [`The commands in the VM could not be listed: ${error.message}`],
	);
	return [text, open, ...host, ...commands].join("\n");
}

/** At the end of a session, so that the commits are on the host even if the VM is not reachable later. */
export async function collectAtClose(session: BoatSession, ctx: ExtensionContext, vm: LiveVm, signal: AbortSignal): Promise<void> {
	const open = await collectOpen(session, vm, signal);
	if (open > 0) say(ctx, `pi-boat: ${waiting(open)}`);
}

const DELIVER = "Deliver";
const DIFF = "Show messages and diffs";
const CANCEL = "Cancel";
const SIGN = "Sign";
const UNSIGNED = "Deliver unsigned";

/**
 * Show the VM's commits, ask, re-create them signed on `boat/<branch>`, and offer to fast-forward the branch. When
 * the branch then has them, the VM's branch moves on to them.
 */
export async function deliver(session: BoatSession, ctx: ExtensionContext): Promise<void> {
	if (!ctx.hasUI) {
		refuse(ctx, "pi-boat: /boat deliver asks before it signs anything, so it needs pi's UI");
		return;
	}
	await session.withVm(async ({ link, binding }) => {
		const { repoPath: root, vmId, branch, baseCommit: base } = binding;
		const vmTip = await session.locked(root, () => collect(link, binding));
		const range = await readRange(root, base, vmTip);
		if (range.length === 0) {
			say(ctx, "The VM has no new commits.");
			return;
		}
		const risky = await riskyPaths(root, base, vmTip);
		const warning =
			risky.length === 0
				? []
				: [
						"",
						"Look at these before you check them out, they can make your machine run something:",
						...risky.slice(0, 20).map((file) => `  ${file}`),
						...(risky.length > 20 ? [`  and ${risky.length - 20} more`] : []),
					];
		const list = range.map((commit) => `  ${commit.id.slice(0, 12)} ${commit.subject}${commit.hasBody ? " [+ message body]" : ""}`);
		say(
			ctx,
			[`${commits(range.length)} in the VM:`, ...list, "", await diffStat(root, base, vmTip), ...warning].join("\n"),
			risky.length > 0 ? "warning" : "info",
		);
		const target = deliveryBranch(branch);
		for (;;) {
			const choice = await ctx.ui.select(`Deliver ${commits(range.length)} to ${target}?`, [DELIVER, DIFF, CANCEL]);
			if (choice === DELIVER) break;
			if (choice !== DIFF) {
				say(ctx, "Nothing was delivered.");
				return;
			}
			await ctx.ui.editor("Messages and diffs of the commits; changes made here are ignored", await commitsWithDiffs(root, base, vmTip));
		}
		const signing = await signingSetup(root);
		if (signing.ask) {
			const question = "Sign the delivered commits?\nYour git config names a key to sign with, but sets commit.gpgsign to false.";
			const choice = await ctx.ui.select(question, [CANCEL, SIGN, UNSIGNED]);
			signing.sign = choice === SIGN;
			if (choice !== SIGN && choice !== UNSIGNED) {
				say(ctx, "Nothing was delivered.");
				return;
			}
		} else if (!signing.sign) {
			const question = "Deliver unsigned?\nYour git config has no user.signingkey and does not set commit.gpgsign to true.";
			if ((await ctx.ui.select(question, [CANCEL, UNSIGNED])) !== UNSIGNED) {
				say(ctx, "Nothing was delivered.");
				return;
			}
		}

		const tip = await session.locked(root, async () => {
			const made = await recreate(root, range, base, await readMap(root, vmId, base), signing);
			await writeMap(root, vmId, base, made.map);
			await setDeliveryBranch(root, branch, made.tip);
			return made.tip;
		});
		say(ctx, `Delivered ${commits(range.length)} to ${target}, ${signing.sign ? "signed and verified" : "not signed"}.`);

		if (!(await isAncestor(root, tip, `refs/heads/${branch}`))) {
			const notForwarded = (why: string) => say(ctx, `${branch} was not fast-forwarded: ${why}. Merge ${target} when you are ready.`, "warning");
			const blocker = await fastForwardBlocker(root, branch, tip);
			if (blocker) return notForwarded(blocker);
			const changes = risky.length > 0 ? ` It changes ${risky.length === 1 ? risky[0] : `${risky.length} files`} listed above.` : "";
			const note = `${branch} gets the ${commits(range.length)}.${changes}`;
			if (!(await ctx.ui.confirm(`Fast-forward ${branch} to ${target}?`, note))) return;
			// The checkout can have changed while the question was open.
			const blocked = await session.locked(root, async () => {
				const why = await fastForwardBlocker(root, branch, tip);
				if (why === undefined) await fastForward(root, tip);
				return why;
			});
			if (blocked !== undefined) return notForwarded(blocked);
		}
		await session.locked(root, async () => {
			// The VM may have been resumed for this delivery, and the delivered commits are uploaded to it.
			const refusal = uploadRefusal(await session.cli.info(vmId));
			if (refusal !== undefined) {
				say(ctx, `The VM's branch was not moved to the delivered commits, nothing is uploaded to it: ${refusal}.`, "warning");
				return;
			}
			try {
				await adoptDelivered(link, binding, vmTip, tip);
			} catch (error) {
				say(
					ctx,
					`The VM's branch was not moved to the delivered commits, it may have new ones: run /boat deliver again. ${(error as Error).message}`,
					"warning",
				);
				return;
			}
			await session.rebase(binding, tip);
		});
	});
}
