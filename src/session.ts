import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { type ExtensionAPI, type ExtensionContext, formatSize, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	type Binding,
	isApproved,
	isBinding,
	readRecord,
	storeApproval,
	type VmRecord,
	withRepoLock,
	writeRecord,
} from "./binding.ts";
import { BoatCli } from "./boat-cli.ts";
import { printable } from "./commits.ts";
import { type BoatConfig, DEFAULT_EXCLUDE, type LoadedConfig, loadConfig, matchesGlob } from "./config.ts";
import { VmLink } from "./link.ts";
import { provision, reconnect } from "./provision.ts";
import { committedFile, inspectRepo, type Repo, repoRoot } from "./repo.ts";
import { ownFolder, planSkillUpload, type SkillUpload, uploadCode, uploadSkill } from "./upload.ts";

const LEASE_RENEWAL_MS = 10 * 60_000;
const BEFORE_CLOSE_TIMEOUT_MS = 15_000;
const GC_TIMEOUT_MS = 5_000;

/** A connected VM and what the host recorded about it. */
export interface LiveVm {
	link: VmLink;
	binding: Binding;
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
		throw new Error(`pi-boat is not ready: ${reason} (/boat retry tries again)`);
	}

	live(): LiveVm | undefined {
		return this.#state.kind === "ready" ? this.#state : undefined;
	}

	get failure(): string | undefined {
		return this.#state.kind === "failed" ? this.#state.reason : undefined;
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

	async status(): Promise<string> {
		const state = this.#state;
		if (state.kind === "preparing") return "pi-boat: preparing the VM";
		if (state.kind === "failed") return `pi-boat is not ready: ${state.reason}\n/boat retry tries again.`;
		const { binding } = state;
		const vm = await this.cli.info(binding.vmId).then(
			(sandbox) => sandbox.state,
			(error: Error) => `unknown (${error.message})`,
		);
		return [
			`VM ${binding.vmId}: ${vm}`,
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
		this.#status("boat: preparing");
		const root = await repoRoot(this.#ctx.cwd);
		const owner = root === undefined ? undefined : OWNERS.get(root);
		if (this.#connectOnly || (owner !== undefined && owner !== this.sessionId)) {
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
		await withRepoLock(this.agentDir, repo.root, signal, () => this.#provisionAndUpload(repo, config, setup, skills, signal));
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
	): Promise<void> {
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
					await this.#setup(link, repo.root, config.setup, signal);
					binding.setupHash = hash;
				}
			}
			signal.throwIfAborted();
			await writeRecord(this.agentDir, binding);
			this.#becomeReady({ link, binding }, false);
		} catch (error) {
			this.#stopLease?.();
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

	async #setup(link: VmLink, cwd: string, script: string, signal: AbortSignal): Promise<void> {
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
		if (result.reason !== "exit" || result.exitCode !== 0) {
			const how = result.reason === "exit" ? `failed with exit code ${result.exitCode}` : `was ${result.reason}`;
			throw new Error(`The setup script ${script} ${how}:\n${output.trim()}`);
		}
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
		const hash = createHash("sha256")
			.update(JSON.stringify([repo.root, config, setup ?? null, contents]))
			.digest("hex");
		const dirty = "Uncommitted changes are not uploaded.";
		const approved = await isApproved(this.agentDir, repo.root, hash);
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
		const summary = [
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
		await storeApproval(this.agentDir, repo.root, hash);
		return { config, skills };
	}

	#saySkipped(skills: readonly SkillUpload[]): void {
		for (const skipped of skills.flatMap((skill) => skill.skipped)) this.#say(`pi-boat: not uploaded: ${skipped}`, "warning");
	}

	#status(text: string): void {
		if (!this.#abort.signal.aborted) this.#ctx.ui.setStatus("boat", printable(text));
	}

	#say(text: string, level: "warning" | "error"): void {
		const shown = printable(text);
		if (this.#ctx.hasUI) this.#ctx.ui.notify(shown, level);
		else process.stderr.write(`${shown}\n`);
	}
}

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
