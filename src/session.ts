import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { type ExtensionAPI, type ExtensionContext, formatSize, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	type ApprovedParts,
	type Binding,
	changedParts,
	isBinding,
	readApproval,
	readRecord,
	storeApproval,
	type VmRecord,
	withRepoLock,
	writeRecord,
} from "./binding.ts";
import { BoatCli, STOPPED_STATES, vmProblem } from "./boat-cli.ts";
import { printable } from "./commits.ts";
import { type BoatConfig, DEFAULT_EXCLUDE, type LoadedConfig, loadConfig, matchesGlob } from "./config.ts";
import type { LeftoverJob } from "./jobs.ts";
import { LISTED_LEFTOVERS, leftoverLines } from "./leftovers.ts";
import { VmLink } from "./link.ts";
import { provision, reconnect } from "./provision.ts";
import { repairTask } from "./prompts.ts";
import { committedFile, inspectRepo, type Repo, repoRoot } from "./repo.ts";
import { ownFolder, planSkillUpload, type SkillUpload, uploadCode, uploadSkill } from "./upload.ts";

const LEASE_RENEWAL_MS = 10 * 60_000;
const BEFORE_CLOSE_TIMEOUT_MS = 15_000;
const GC_TIMEOUT_MS = 5_000;
const LIST_TIMEOUT_MS = 10_000;
const CHECK_TIMEOUT_MS = 3_000;
const CHECK_REUSED_MS = 2_000;
const LEFTOVERS_MESSAGE = "boat-jobs";

/** A connected VM and what the host recorded about it. */
export interface LiveVm {
	link: VmLink;
	binding: Binding;
}

interface CustomMessage {
	customType?: string;
	details?: unknown;
}

const jobKey = (job: LeftoverJob) => `${job.id} ${job.how}`;

/** What such a message said about which command. */
const toldJobs = (message: CustomMessage): string[] =>
	message.customType === LEFTOVERS_MESSAGE ? ((message.details as { jobs?: string[] } | undefined)?.jobs ?? []) : [];

/** What the setup script printed at its end, and how it ended. */
interface SetupFailure {
	script: string;
	how: string;
	output: string;
}

type State = { kind: "preparing" } | ({ kind: "ready" } & LiveVm) | { kind: "failed"; reason: string };

// Why a pi that nobody meant to be a child only connects: it inherited the variable.
const INHERITED_CHILD =
	". This pi was started from a pi-subagents child (PI_SUBAGENT_CHILD=1), so it only uses a VM that another session " +
	"prepared. Start pi --boat from a normal terminal, or with env -u PI_SUBAGENT_CHILD.";

// Which session of this process prepared a repository's VM; sessions of the same process that join it only connect.
const OWNERS: Map<string, string> = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-boat.owners")] ??=
	new Map()) as Map<string, string>;

/** Connect to the VM that was prepared for the repository; nothing is created, resumed or uploaded. */
export async function connectRepo(cli: BoatCli, agentDir: string, repoPath: string, hint = ""): Promise<LiveVm> {
	const binding = await readRecord(agentDir, repoPath);
	if (!isBinding(binding)) throw new Error(`No boat VM has been prepared for ${repoPath}${hint}`);
	return { link: new VmLink(cli, binding), binding };
}

/** Keep the VM for another lease, again and again, while this process runs. */
export function startLease(cli: Pick<BoatCli, "extend">, { vmId, leaseMinutes }: Pick<Binding, "vmId" | "leaseMinutes">, failed: (error: Error) => void): () => void {
	const timer = setInterval(() => {
		cli.extend(vmId, leaseMinutes * 60).catch(failed);
	}, LEASE_RENEWAL_MS);
	timer.unref();
	return () => clearInterval(timer);
}

/** The boat side of one pi session: its VM, from preparation to shutdown. */
export class BoatSession {
	readonly cli = new BoatCli();
	readonly agentDir = getAgentDir();
	readonly sessionId: string;
	/** Run before the connection closes, while the VM is still reachable. */
	readonly beforeClose: ((live: LiveVm, signal: AbortSignal) => Promise<void>)[] = [];
	readonly #pi: ExtensionAPI;
	readonly #ctx: ExtensionContext;
	readonly #connectOnly: boolean;
	readonly #hint: string;
	#abort = new AbortController();
	#precondition: () => void = () => {};
	#state: State = { kind: "preparing" };
	#prepared: Promise<void> = Promise.resolve();
	#exclude: string[] = DEFAULT_EXCLUDE;
	#stopLease: (() => void) | undefined;
	#ownedRepo: string | undefined;
	#prepares = false;
	#check: { vmId: string; since: number; stopped: Promise<string | undefined> } | undefined;
	/** Progress lines written to stderr, so that a step that repeats is written once. */
	readonly #written = new Set<string>();
	/** Commands of the VM the user and the agent were told about. */
	readonly #told = new Set<string>();
	/** `jobKey` of the ended ones among them that no request to the model has carried yet. */
	readonly #unread = new Set<string>();

	constructor(pi: ExtensionAPI, ctx: ExtensionContext, options: { connectOnly: boolean; inheritedChild?: boolean }) {
		this.#pi = pi;
		this.#ctx = ctx;
		this.#connectOnly = options.connectOnly;
		this.#hint = options.inheritedChild ? INHERITED_CHILD : "";
		this.sessionId = ctx.sessionManager.getSessionId();
	}

	/** Start preparing; `ready` waits for it. `precondition` failing fails this preparation and every retry. */
	start(precondition: () => void = this.#precondition): void {
		this.#precondition = precondition;
		this.#abort = new AbortController();
		this.#state = { kind: "preparing" };
		this.#written.clear();
		this.#check = undefined;
		const signal = this.#abort.signal;
		this.#prepared = this.#prepare(signal).catch((error: Error) => {
			// Tool results and dialogs show the reason, and it can carry what the VM or the project's files said.
			this.#state = { kind: "failed", reason: printable(error.message) };
			if (signal.aborted) return;
			this.#status("boat: not ready");
			this.#say(`pi-boat: ${error.message}`, "error");
		});
	}

	/** Prepare again, for instance after the VM was stopped. */
	async retry(): Promise<void> {
		if (this.#state.kind === "preparing") return this.#prepared;
		await this.#disconnect();
		this.start();
		await this.#prepared;
	}

	/** Resolves once preparation has finished, successfully or not. */
	settled(): Promise<void> {
		return this.#prepared;
	}

	/** The connected VM, waiting for preparation; throws why there is none. */
	async ready(): Promise<LiveVm> {
		await this.#prepared;
		if (this.#state.kind === "ready") return this.#state;
		const reason = this.#state.kind === "failed" ? this.#state.reason : "pi-boat is preparing again";
		throw new Error(this.notReady(reason));
	}

	/** `ready`, for new work: a VM that boat stopped can still answer for minutes, but what it does then may be lost. */
	async usable(): Promise<LiveVm> {
		const live = await this.ready();
		const stopped = await this.stopped();
		if (stopped !== undefined) throw new Error(`${stopped}, so nothing was run. Run /boat retry.`);
		return live;
	}

	/** What boat says when the session's VM is stopped or gone; not knowing counts as running. */
	async stopped(): Promise<string | undefined> {
		const vmId = this.live()?.binding.vmId;
		if (vmId === undefined) return undefined;
		if (this.#check?.vmId !== vmId || Date.now() - this.#check.since > CHECK_REUSED_MS) {
			const stopped = vmProblem(this.cli, vmId, AbortSignal.timeout(CHECK_TIMEOUT_MS)).then(
				(problem) => (problem && problem.kind !== "unauthorized" ? problem.message : undefined),
				() => undefined,
			);
			this.#check = { vmId, since: Date.now(), stopped };
		}
		return this.#check.stopped;
	}

	notReady(reason: string): string {
		const retry = this.#hint !== "" && reason.endsWith(this.#hint) ? "" : " (/boat retry tries again)";
		return `pi-boat is not ready: ${reason}${retry}`;
	}

	live(): LiveVm | undefined {
		return this.#state.kind === "ready" ? this.#state : undefined;
	}

	get failure(): string | undefined {
		return this.#state.kind === "failed" ? this.#state.reason : undefined;
	}

	/** Whether this session prepares the VM and uploads to it, rather than joining what another one prepared. */
	get prepares(): boolean {
		return this.#prepares;
	}

	/** Tool name patterns that are blocked. */
	get exclude(): readonly string[] {
		return this.#exclude;
	}

	/** One change of the repository's VM or its commits at a time, across pi processes. */
	locked<T>(repoPath: string, run: () => Promise<T>, signal = this.#abort.signal): Promise<T> {
		return withRepoLock(this.agentDir, repoPath, signal, run);
	}

	/** What the host recorded about the VM of the repository pi runs in. */
	async record(): Promise<{ repoPath: string; record: VmRecord | Binding | undefined }> {
		const repoPath = await repoRoot(this.#ctx.cwd);
		if (repoPath === undefined) throw new Error(`Not a git repository: ${this.#ctx.cwd}`);
		return { repoPath, record: await readRecord(this.agentDir, repoPath) };
	}

	/**
	 * Run something with the repository's VM, for a command of the user: over the session's connection, or, when
	 * there is none or the VM stopped since, over a new one. A stopped VM is resumed.
	 */
	async withVm<T>(run: (vm: LiveVm) => Promise<T>): Promise<T> {
		await this.#prepared;
		const { repoPath, record } = await this.record();
		if (!isBinding(record)) throw new Error(`No boat VM has been prepared for ${repoPath}${this.#hint}`);
		const live = this.live();
		if (live?.binding.vmId === record.vmId && (await this.#running(record.vmId))) {
			return run({ link: live.link, binding: record });
		}
		const { link, address } = await reconnect(
			{
				cli: this.cli,
				agentDir: this.agentDir,
				config: record,
				signal: this.#abort.signal,
				progress: (text) => this.#status(`boat: ${text}`),
			},
			record.vmId,
		);
		try {
			const binding = { ...record, ...address };
			await writeRecord(this.agentDir, binding);
			return await run({ link, binding });
		} finally {
			await link.close();
		}
	}

	/** The session's VM, while it is the recorded one and runs: for what must never start or resume it. */
	async runningVm(): Promise<LiveVm | undefined> {
		const live = this.live();
		const { record } = await this.record();
		if (!live || !isBinding(record) || record.vmId !== live.binding.vmId) return undefined;
		return (await this.#running(record.vmId)) ? { link: live.link, binding: record } : undefined;
	}

	#running(vmId: string): Promise<boolean> {
		return this.cli.info(vmId).then(
			({ state }) => state === "ready" || state === "idle",
			() => false,
		);
	}

	/** Record the host commit the VM's branch now starts from. */
	async rebase(binding: Binding, baseCommit: string): Promise<void> {
		await writeRecord(this.agentDir, { ...binding, baseCommit });
		const live = this.live();
		if (live?.binding.vmId === binding.vmId) live.binding.baseCommit = baseCommit;
	}

	/** A request to the model carries these messages: the ends of commands they report count as read. */
	requested(messages: readonly object[]): void {
		const live = this.live();
		if (!live || this.#unread.size === 0) return;
		const read = messages
			.flatMap(toldJobs)
			.filter((key) => this.#unread.delete(key))
			.map((key) => key.split(" ", 1)[0]!);
		if (read.length > 0) void live.link.jobs.acknowledge(read).catch(() => {});
	}

	async status(): Promise<string> {
		const state = this.#state;
		if (state.kind === "preparing") return "pi-boat: preparing the VM";
		if (state.kind === "failed") return this.notReady(state.reason);
		const { binding } = state;
		const vm = await this.cli.info(binding.vmId).then(
			(sandbox) => sandbox.state,
			(error: Error) => `unknown (${error.message})`,
		);
		return [
			// boat can say so while the machine still runs.
			...(STOPPED_STATES.has(vm)
				? [`VM ${binding.vmId}: boat reports it as ${vm}`, "Commands may still run in it for a while; don't rely on what they do."]
				: [`VM ${binding.vmId}: ${vm}`]),
			`SSH ${binding.endpoint.host}:${binding.endpoint.port}`,
			`Branch ${binding.branch}, uploaded up to ${binding.baseCommit.slice(0, 12)}`,
			`Lease ${binding.leaseMinutes} minutes, renewed while pi runs`,
		].join("\n");
	}

	async close(): Promise<void> {
		this.#abort.abort();
		await this.#prepared;
		const live = this.live();
		if (live) {
			const deadline = AbortSignal.timeout(BEFORE_CLOSE_TIMEOUT_MS);
			const hooks = (async () => {
				for (const hook of this.beforeClose) await hook(live, deadline);
			})();
			await within(BEFORE_CLOSE_TIMEOUT_MS, hooks).catch((error: Error) => this.#say(`pi-boat: ${error.message}`, "warning"));
			// Best effort: a later session collects what is left.
			await live.link.jobs.gc({ signal: AbortSignal.timeout(GC_TIMEOUT_MS) }).catch(() => {});
		}
		await this.#disconnect();
		if (this.#ownedRepo !== undefined && OWNERS.get(this.#ownedRepo) === this.sessionId) OWNERS.delete(this.#ownedRepo);
		this.#state = { kind: "failed", reason: "the session has ended" };
	}

	/** Let go of the VM, which is being removed: the tools stay blocked until `/boat retry`. */
	async discard(reason: string): Promise<void> {
		await this.#prepared;
		await this.#disconnect();
		if (this.#ownedRepo !== undefined && OWNERS.get(this.#ownedRepo) === this.sessionId) OWNERS.delete(this.#ownedRepo);
		this.#state = { kind: "failed", reason };
		this.#status("boat: not ready");
	}

	async #disconnect(): Promise<void> {
		this.#stopLease?.();
		this.#stopLease = undefined;
		await this.live()?.link.close();
		this.#state = { kind: "failed", reason: "disconnected" };
	}

	async #prepare(signal: AbortSignal): Promise<void> {
		const root = await repoRoot(this.#ctx.cwd);
		const owner = root === undefined ? undefined : OWNERS.get(root);
		this.#prepares = !this.#connectOnly && (owner === undefined || owner === this.sessionId);
		this.#status("boat: preparing");
		if (!this.#prepares) {
			await this.#connect(root);
			return;
		}
		this.#precondition();
		const repo = await inspectRepo(this.#ctx.cwd);
		const trusted = this.#ctx.isProjectTrusted();
		if (!trusted && existsSync(path.join(repo.root, ".pi", "boat.json"))) {
			this.#say("pi-boat: .pi/boat.json is ignored because the project is not trusted", "warning");
		}
		const loaded = await loadConfig({ repoRoot: repo.root, agentDir: this.agentDir, projectTrusted: trusted });
		this.#exclude = loaded.config.exclude;
		const script = loaded.config.setup;
		const setup = script === undefined ? undefined : await committedFile(repo.root, repo.head, script);
		if (script !== undefined && setup === undefined) throw new Error(`The setup script ${script} is not a committed file`);
		signal.throwIfAborted();
		const { config, skills } = await this.#approve(repo, loaded, setup, signal);

		this.#ownedRepo = repo.root;
		OWNERS.set(repo.root, this.sessionId);
		const broken = await withRepoLock(this.agentDir, repo.root, signal, () => this.#provisionAndUpload(repo, config, setup, skills, signal));
		if (broken) await this.#offerRepair(broken.live, broken.failure, signal);
		const live = this.live();
		if (live) await this.#tellLeftovers(live.link, signal);
	}

	/** Tell the user now, and the agent with its next request, what an earlier or another session left in the VM. */
	async #tellLeftovers(link: VmLink, signal: AbortSignal): Promise<void> {
		let jobs: LeftoverJob[];
		try {
			jobs = await link.jobs.leftovers(AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]));
		} catch (error) {
			if (!signal.aborted) this.#say(`pi-boat: the commands in the VM could not be listed: ${(error as Error).message}`, "warning");
			return;
		}
		const news = jobs.filter((job) => !job.followed && !this.#told.has(job.id));
		if (news.length === 0 || signal.aborted) return;
		const shown = news.slice(0, LISTED_LEFTOVERS);
		for (const job of shown) {
			this.#told.add(job.id);
			if (job.state !== "running") this.#unread.add(jobKey(job));
		}
		const text = (listed: readonly LeftoverJob[]) =>
			[
				"pi-boat: commands from an earlier or another session in this VM, or cut off by /boat retry, that still run or whose end pi-boat has no record of having passed on:",
				...leftoverLines(listed),
			].join("\n");
		this.#say(text(news), "warning");
		// A continued session still holds what an earlier start told the agent.
		const known = new Set(
			this.#ctx.sessionManager.getBranch().flatMap((entry) => (entry.type === "custom_message" ? toldJobs(entry) : [])),
		);
		const untold = shown.filter((job) => !known.has(jobKey(job)));
		if (untold.length === 0) return;
		this.#pi.sendMessage(
			{ customType: LEFTOVERS_MESSAGE, content: printable(text(untold)), display: false, details: { jobs: untold.map(jobKey) } },
			// Neither starts a turn. While idle, nothing is written to the session before a prompt carries it.
			this.#ctx.isIdle() ? { deliverAs: "nextTurn" } : { triggerTurn: false },
		);
	}

	async #connect(root: string | undefined): Promise<void> {
		if (root === undefined) throw new Error(`Not a git repository: ${this.#ctx.cwd}`);
		const live = await connectRepo(this.cli, this.agentDir, root, this.#hint);
		this.#exclude = live.binding.exclude;
		await this.cli.extend(live.binding.vmId, live.binding.leaseMinutes * 60);
		this.#becomeReady(live);
	}

	async #provisionAndUpload(
		repo: Repo,
		config: BoatConfig,
		setup: string | undefined,
		skills: SkillUpload[],
		signal: AbortSignal,
	): Promise<{ live: LiveVm; failure: SetupFailure } | undefined> {
		const record = await readRecord(this.agentDir, repo.root);
		const previous = isBinding(record) ? record : undefined;
		if (previous && previous.branch !== repo.branch) {
			throw new Error(`The VM holds the branch ${previous.branch}; switch back to it, or remove the VM with /boat rm`);
		}
		const { link, address } = await provision(
			{
				cli: this.cli,
				agentDir: this.agentDir,
				repoPath: repo.root,
				config,
				signal,
				progress: (text) => this.#status(`boat: ${text}`),
				warn: (text) => this.#say(`pi-boat: ${text}`, "warning"),
			},
			record,
		);
		try {
			// A replaced or recreated VM starts from nothing, whatever the old one had.
			const same = previous?.vmId === address.vmId ? previous : undefined;
			this.#status("boat: uploading the code");
			const baseCommit = await uploadCode(link, repo, same?.baseCommit, signal);
			// Recorded at once: preparation can still fail, and the record must not point before this upload.
			if (same) await writeRecord(this.agentDir, { ...same, ...address, baseCommit });
			await ownFolder(link, this.#ctx.cwd, signal);
			const binding: Binding = {
				...address,
				repoPath: repo.root,
				branch: repo.branch,
				baseCommit,
				exclude: config.exclude,
				leaseMinutes: config.leaseMinutes,
				setupHash: same?.setupHash,
			};
			this.#stopLease = startLease(this.cli, binding, (error) => this.#say(`pi-boat: the lease was not renewed: ${error.message}`, "warning"));
			if (skills.length > 0) this.#status("boat: uploading skills");
			for (const skill of skills) await uploadSkill(link, skill, signal);
			if (setup !== undefined && config.setup !== undefined) {
				const hash = createHash("sha256").update(setup).digest("hex");
				if (hash !== binding.setupHash) {
					// Forgotten first, so that a script that fails runs again at the next start.
					binding.setupHash = undefined;
					const failure = await this.#setup(link, repo.root, config.setup, signal);
					if (failure) {
						if (!this.#ctx.hasUI) throw setupError(failure);
						await writeRecord(this.agentDir, binding);
						return { live: { link, binding }, failure };
					}
					binding.setupHash = hash;
				}
			}
			signal.throwIfAborted();
			await writeRecord(this.agentDir, binding);
			this.#becomeReady({ link, binding }, false);
			if (!same && this.#ctx.hasUI && !existsSync(path.join(repo.root, ".pi", "boat.json"))) {
				this.#ctx.ui.notify("pi-boat: this repository has no setup script for its VM. /boat init has the agent write and test one.", "info");
			}
			return undefined;
		} catch (error) {
			this.#stopLease?.();
			// What ran during this preparation, such as the setup script, was read here.
			await link.jobs.gc({ signal: AbortSignal.timeout(GC_TIMEOUT_MS) }).catch(() => {});
			await link.close();
			throw error;
		}
	}

	#becomeReady({ link, binding }: LiveVm, lease = true): void {
		if (lease) {
			this.#stopLease = startLease(this.cli, binding, (error) => this.#say(`pi-boat: the lease was not renewed: ${error.message}`, "warning"));
		}
		this.#state = { kind: "ready", link, binding };
		this.#status(`boat: ${binding.vmId}`);
		// Also installs the job supervisor, so that the first command takes one request.
		link.jobs.gc().catch(() => {});
	}

	async #setup(link: VmLink, cwd: string, script: string, signal: AbortSignal): Promise<SetupFailure | undefined> {
		this.#status(`boat: running ${script}`);
		let output = "";
		const result = await link.jobs.run({
			command: ["bash", "--", script],
			cwd,
			signal,
			onData: (bytes) => {
				output = (output + bytes.toString("utf8")).slice(-4000);
			},
		});
		if (result.reason === "exit" && result.exitCode === 0) return undefined;
		signal.throwIfAborted();
		const how = result.reason === "exit" ? `failed with exit code ${result.exitCode}` : `was ${result.reason}`;
		return { script, how, output: output.trim() };
	}

	/** Without a working setup the tools stay blocked, unless the user lets the agent repair it in the VM. */
	async #offerRepair({ link, binding }: LiveVm, failure: SetupFailure, signal: AbortSignal): Promise<void> {
		this.#say(`pi-boat: ${setupError(failure).message}`, "error");
		const question = `The setup script ${printable(failure.script)} ${failure.how}. Let the agent repair it in the VM?`;
		const choice = await this.#ctx.ui.select(question, ["Repair it", "Keep the tools blocked"], { signal }).catch(() => undefined);
		if (choice !== "Repair it" || signal.aborted) {
			this.#stopLease?.();
			await link.jobs.gc({ signal: AbortSignal.timeout(GC_TIMEOUT_MS) }).catch(() => {});
			await link.close();
			throw setupError(failure);
		}
		this.#becomeReady({ link, binding }, false);
		this.#pi.sendUserMessage(repairTask(failure.script, printable(failure.output)), { deliverAs: "followUp" });
	}

	async #selectedSkills(config: BoatConfig, root: string): Promise<SkillUpload[]> {
		if (config.skills.length === 0) return [];
		const skills = this.#pi
			.getCommands()
			.filter((command) => command.source === "skill")
			.map((command) => ({ name: command.name.replace(/^skill:/, ""), filePath: command.sourceInfo.path }))
			.filter((skill) => matchesGlob(config.skills, skill.name))
			.sort((a, b) => (a.name < b.name ? -1 : 1));
		return Promise.all(skills.map((skill) => planSkillUpload(skill, { repoRoot: root, agentDir: this.agentDir })));
	}

	/** The configuration and the skills to prepare the VM with, once that is approved. */
	async #approve(
		repo: Repo,
		{ config, unapproved, requested }: LoadedConfig,
		setup: string | undefined,
		signal: AbortSignal,
	): Promise<{ config: BoatConfig; skills: SkillUpload[] }> {
		const skills = await this.#selectedSkills(config, repo.root);
		const uploaded = skills.filter((skill) => skill.files.length > 0);
		const contents = uploaded.map(({ name, folder, files }) => [name, folder, files.map((file) => [file.target, file.sha256, file.executable])]);
		const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
		const hash = sha256([repo.root, config, setup ?? null, contents]);
		const dirty = "Uncommitted changes are not uploaded.";
		const previous = await readApproval(this.agentDir, repo.root);
		const approved = previous?.hash === hash;
		if (approved || this.#pi.getFlag("boat-yes") === true) {
			if (repo.dirty) this.#say(`pi-boat: ${dirty}`, "warning");
			if (approved || requested.length === 0) {
				this.#saySkipped(skills);
				return { config, skills };
			}
			this.#say(
				`pi-boat: --boat-yes does not approve what .pi/boat.json asks for, so its ${requested.join(", ")} ` +
					`${requested.length === 1 ? "is" : "are"} ignored. Run pi --boat once without --boat-yes to approve.`,
				"warning",
			);
			const reduced = await this.#selectedSkills(unapproved, repo.root);
			this.#saySkipped(reduced);
			return { config: unapproved, skills: reduced };
		}
		this.#saySkipped(skills);
		if (!this.#ctx.hasUI) {
			throw new Error("Uploading this repository needs your approval: run pi --boat interactively once, or add --boat-yes");
		}
		const listed = uploaded.map(({ name, folder, files }) => {
			const bytes = files.reduce((total, file) => total + file.size, 0);
			return `\n  ${name} (${folder}): ${files.length} ${files.length === 1 ? "file" : "files"}, ${formatSize(bytes)}`;
		});
		const parts: ApprovedParts = {
			settings: Object.fromEntries(Object.entries(config).map(([key, value]) => [key, JSON.stringify(value ?? null)])),
			setupScript: sha256(setup ?? null),
			skills: Object.fromEntries(contents.map(([name, ...content]) => [name as string, sha256(content)])),
		};
		const record = await readRecord(this.agentDir, repo.root);
		const summary = [
			`VM: ${record ? `${record.vmId} is recorded and is used again if boat still has it` : "none yet"}`,
			`Why it asks: ${whyAsked(previous?.parts, parts, previous !== undefined, record !== undefined)}`,
			`Repository: ${repo.root}, branch ${repo.branch}`,
			`Remote: ${repo.remoteUrl ?? "none"}`,
			`Machine: ${config.machine}`,
			`Lease: ${config.leaseMinutes} minutes`,
			`Round trip limit: ${config.maxRoundTripMs} ms, a new VM further away is replaced`,
			`Setup script: ${config.setup ?? "none"}`,
			`Uploaded skills:${listed.join("") || " none"}`,
			`Blocked tools: ${config.exclude.join(", ")}`,
			...(repo.dirty ? [dirty] : []),
		].join("\n");
		// Not a confirmation: that preselects Yes, so Enter would upload.
		const question = `Upload this repository to a boat VM?\n${printable(summary)}`;
		if ((await this.#ctx.ui.select(question, ["Cancel", "Upload"], { signal })) !== "Upload") {
			throw new Error("Not approved: no VM was created and nothing was uploaded");
		}
		await storeApproval(this.agentDir, repo.root, { hash, parts });
		return { config, skills };
	}

	#saySkipped(skills: readonly SkillUpload[]): void {
		for (const skipped of skills.flatMap((skill) => skill.skipped)) this.#say(`pi-boat: not uploaded: ${skipped}`, "warning");
	}

	#status(text: string): void {
		if (this.#abort.signal.aborted) return;
		const shown = printable(text);
		this.#ctx.ui.setStatus("boat", shown);
		// Without a UI there is no footer to show the progress of a preparation in.
		if (this.#ctx.hasUI || !this.#prepares || this.#written.has(shown)) return;
		this.#written.add(shown);
		process.stderr.write(`${shown}\n`);
	}

	#say(text: string, level: "warning" | "error"): void {
		const shown = printable(text);
		if (this.#ctx.hasUI) this.#ctx.ui.notify(shown, level);
		else process.stderr.write(`${shown}\n`);
	}
}

function whyAsked(before: ApprovedParts | undefined, now: ApprovedParts, approvedBefore: boolean, hasVm: boolean): string {
	if (!approvedBefore) {
		return hasVm
			? "first interactive approval, although a VM exists (an earlier start with --boat-yes)"
			: "nothing is approved for this repository yet";
	}
	const changed = before ? changedParts(before, now) : [];
	return changed.length > 0 ? `changed since your last approval: ${changed.join(", ")}` : "something changed since your last approval";
}

const setupError = ({ script, how, output }: SetupFailure) => new Error(`The setup script ${script} ${how}:\n${output}`);

async function within<T>(milliseconds: number, work: Promise<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error("Collecting from the VM took too long")), milliseconds);
	});
	try {
		return await Promise.race([work, late]);
	} finally {
		clearTimeout(timer);
	}
}
