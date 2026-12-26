// `/boat init` outside a boat session: propose a setup from reading the repository, before there is any VM.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext, JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { CancellableLoader } from "@earendil-works/pi-tui";
import { BoatCli, BoatUnauthorizedError } from "./boat-cli.ts";
import { refuse, say } from "./commands.ts";
import { printable } from "./commits.ts";
import { parseConfig } from "./config.ts";
import { HELPER_TOOLS, PROPOSE, type Proposal, proposalProblem } from "./init-helper.ts";
import { investigateTask } from "./prompts.ts";
import { git, gitBytes, inspectRepo, isInside } from "./repo.ts";

class Cancelled extends Error {}

const TIMEOUT_MS = 20 * 60_000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 50_000;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const BATCH_BYTES = 16 * 1024 * 1024;
const HEADER_BYTES = 80;
const SCRIPT = ".boat/setup.sh";
const COMPOSE = ".boat/compose.yaml";
const CONFIG = ".pi/boat.json";
// What the helper has no use for: servers it could start, and the user's other texts for agents.
const QUIET = ["--no-mcp", "--no-skills", "--no-prompt-templates", "--no-approve"];
const HELPER = fileURLToPath(new URL("./init-helper.ts", import.meta.url));

/** What the user has to do before `pi --boat` can work, as far as it can be told. */
async function missing(cli: BoatCli): Promise<string[]> {
	try {
		await cli.signedIn(AbortSignal.timeout(10_000));
		return [];
	} catch (error) {
		if (error instanceof BoatUnauthorizedError) return ["Sign in to boat: boat login"];
		if (/ENOENT/.test((error as Error).message)) {
			return ["Install the boat CLI: curl -fsSL https://boat.dev/install | sh", "Sign in to boat: boat login"];
		}
		return [];
	}
}

/** How this pi was started, to start another one. */
function piCommand(): [string, ...string[]] {
	const script = process.argv[1];
	if (script && !script.startsWith("/$bunfs/root/") && existsSync(script)) return [process.execPath, script];
	return /^(?:node|bun)$/.test(path.basename(process.execPath)) ? ["pi"] : [process.execPath];
}

/** The committed files in a temporary folder: no ignored or uncommitted ones, no `.git`, no links. */
async function withSnapshot<T>(root: string, head: string, signal: AbortSignal, run: (folder: string) => Promise<T>): Promise<T> {
	const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "pi-boat-init-")));
	const clean = () => rmSync(scratch, { recursive: true, force: true });
	process.once("exit", clean);
	try {
		const folder = path.join(scratch, "repository");
		await writeSnapshot(root, head, folder, path.join(scratch, "index"), signal);
		return await run(folder);
	} catch (error) {
		throw signal.aborted ? new Cancelled("cancelled") : error;
	} finally {
		process.off("exit", clean);
		await rm(scratch, { recursive: true, force: true });
	}
}

/** Not a checkout: that would run the user's git filters, which can decrypt secrets. */
export async function writeSnapshot(root: string, head: string, folder: string, index: string, signal: AbortSignal): Promise<void> {
	await mkdir(folder);
	const env = { GIT_INDEX_FILE: index };
	// An index of its own, because git refuses paths such as `../x` or `.git/config` in one.
	await git(root, ["read-tree", head], { env, signal });
	const entries = (await git(root, ["ls-files", "-s", "-z"], { env, signal })).split("\0").flatMap((line) => {
		const [, mode, id, file] = /^(\d+) ([0-9a-f]+) 0\t(.+)$/s.exec(line) ?? [];
		// Without a `HEAD` in it, git never takes a folder for a repository, whose config could run commands.
		return mode?.startsWith("100") && id && file && path.basename(file).toLowerCase() !== "head" ? [{ id, file }] : [];
	});
	const quiet = { env: { GIT_NO_LAZY_FETCH: "1" }, signal };
	const lines = (await git(root, ["cat-file", "--batch-check"], { ...quiet, input: entries.map(({ id }) => `${id}\n`).join("") })).split("\n");
	const blobs = entries
		.map((entry, index) => ({ ...entry, size: blobSize(lines[index] ?? "", entry.id) }))
		.filter((blob): blob is Blob => blob.size !== undefined && blob.size <= MAX_FILE_BYTES);
	let total = 0;
	let batch: Blob[] = [];
	let bytes = 0;
	const flush = async () => {
		const out = await gitBytes(root, ["cat-file", "--batch"], { ...quiet, input: batch.map(({ id }) => `${id}\n`).join("") });
		let at = 0;
		for (const { id, file, size } of batch) {
			const start = out.indexOf("\n", at) + 1;
			if (start === 0 || blobSize(out.toString("latin1", at, start - 1), id) !== size) throw new Error(`git could not read ${file}`);
			await writeCopy(folder, file, out.subarray(start, start + size));
			at = start + size + 1;
		}
		batch = [];
		bytes = 0;
	};
	for (const blob of blobs.slice(0, MAX_FILES)) {
		total += blob.size;
		if (total > MAX_TOTAL_BYTES) break;
		batch.push(blob);
		bytes += blob.size + HEADER_BYTES;
		if (bytes > BATCH_BYTES) await flush();
	}
	if (batch.length > 0) await flush();
}

interface Blob {
	id: string;
	file: string;
	size: number;
}

/** From a line of `git cat-file`; `undefined` when the object is missing. */
function blobSize(line: string, id: string): number | undefined {
	const [, found, size] = /^([0-9a-f]+) blob (\d+)$/.exec(line) ?? [];
	return found === id ? Number(size) : undefined;
}

async function writeCopy(folder: string, file: string, content: Uint8Array): Promise<void> {
	const target = path.join(folder, file);
	if (!isInside(folder, target)) throw new Error(`Not a path in the repository: ${file}`);
	try {
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(target, content, { flag: "wx" });
	} catch (error) {
		// Names that differ only in case are one file on some file systems; the first one stays.
		if (!["EEXIST", "EISDIR", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
	}
}

/** Git settings for what the user's extensions run in the copy. */
export function gitRefusesBare(): NodeJS.ProcessEnv {
	const count = Number(process.env.GIT_CONFIG_COUNT) || 0;
	return {
		GIT_CONFIG_COUNT: String(count + 1),
		[`GIT_CONFIG_KEY_${count}`]: "safe.bareRepository",
		[`GIT_CONFIG_VALUE_${count}`]: "explicit",
	};
}

/** Let a second pi with the session's model read a folder; it can't do anything else. */
async function investigate(
	root: string,
	task: string,
	model: readonly string[],
	signal: AbortSignal,
	progress: (text: string) => void,
): Promise<Proposal> {
	const [command, ...prefix] = piCommand();
	const args = ["--mode", "json", "--print", "--no-session", ...QUIET, "--extension", HELPER, "--tools", HELPER_TOOLS.join(","), ...model, task];
	const child: ChildProcessByStdio<null, Readable, Readable> = spawn(command, [...prefix, ...args], {
		cwd: root,
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, ...gitRefusesBare(), PI_BOAT_INIT_ROOT: root, PI_TGREP_DISABLED: "1" },
	});
	const stop = () => void child.kill();
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
	bounded.addEventListener("abort", stop, { once: true });
	process.once("exit", stop);
	let proposal: Proposal | undefined;
	let problem = "";
	let buffered = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => (problem = (problem + chunk).slice(-2000)));
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		const lines = (buffered + chunk).split("\n");
		buffered = lines.pop() ?? "";
		for (const line of lines) {
			let event: JsonAgentSessionEvent;
			try {
				event = JSON.parse(line) as JsonAgentSessionEvent;
			} catch {
				continue;
			}
			if (typeof event !== "object" || event === null) continue;
			if (event.type === "tool_execution_start") {
				const file = (event.args as { path?: unknown } | undefined)?.path;
				const shown = typeof file === "string" ? path.relative(root, path.resolve(root, file)) || "." : ".";
				progress(event.toolName === PROPOSE ? "writing the proposal" : `${event.toolName} ${shown}`);
			}
			if (event.type === "tool_execution_end" && event.toolName === PROPOSE && !event.isError) {
				const { details } = (event.result ?? {}) as { details?: unknown };
				if (proposalProblem(details) === undefined) proposal = details as Proposal;
			}
			if (event.type === "message_end" && event.message?.role === "assistant" && event.message.errorMessage) {
				problem = event.message.errorMessage;
			}
		}
	});
	try {
		const code = await new Promise<number | null>((resolve, reject) => {
			child.on("error", reject);
			child.on("close", resolve);
		});
		if (signal.aborted) throw new Cancelled("cancelled");
		if (bounded.aborted) throw new Error("the agent took longer than 20 minutes");
		if (!proposal) throw new Error(problem.trim() || `the agent ended without a proposal (exit code ${code})`);
		return proposal;
	} finally {
		bounded.removeEventListener("abort", stop);
		process.off("exit", stop);
	}
}

/** Show what the helper does until it is done; Esc cancels it. */
async function withProgress<T>(
	ctx: ExtensionCommandContext,
	work: (signal: AbortSignal, progress: (text: string) => void) => Promise<T>,
): Promise<T> {
	const abort = new AbortController();
	const started = Date.now();
	const line = (text: string) =>
		`Reading the repository, ${Math.round((Date.now() - started) / 1000)} s: ${printable(text).replace(/\s+/g, " ").slice(0, 80)} (Esc cancels)`;
	let show = (text: string) => ctx.ui.setStatus("boat-init", line(text));
	const running = work(abort.signal, (text) => show(text));
	try {
		if (ctx.mode !== "tui") return await running;
		await ctx.ui.custom<void>((tui, theme, _keys, done) => {
			const loader = new CancellableLoader(
				tui,
				(text) => theme.fg("accent", text),
				(text) => theme.fg("muted", text),
				line("starting"),
			);
			loader.onAbort = () => abort.abort();
			show = (text) => loader.setMessage(line(text));
			running.then(
				() => done(),
				() => done(),
			);
			return loader;
		});
		return await running;
	} finally {
		ctx.ui.setStatus("boat-init", undefined);
	}
}

/** The project's configuration as it is in the file, so that nothing in it is lost. */
async function readProject(root: string): Promise<Record<string, unknown>> {
	const file = path.join(root, CONFIG);
	if (!existsSync(file)) return {};
	const text = await readFile(file, "utf8");
	parseConfig(text, file, "project");
	return JSON.parse(text) as Record<string, unknown>;
}

function refuseLinks(root: string, files: readonly string[]): void {
	for (const file of files.flatMap((name) => [path.dirname(name), name])) {
		if (lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error(`${file} is a symbolic link; pi-boat does not write through it`);
		}
	}
}

export async function onboard(pi: ExtensionAPI, ctx: ExtensionCommandContext, notes: string): Promise<void> {
	if (!ctx.hasUI) {
		refuse(ctx, "pi-boat: /boat init shows its files before it writes them, so it needs pi's UI");
		return;
	}
	const { root, head } = await inspectRepo(ctx.cwd);
	const project = await readProject(root);
	if (!ctx.model) throw new Error("no model is selected");
	if (project.setup !== undefined) {
		const question = `This repository already has a setup script, ${printable(String(project.setup))}.\npi --boat uses it.`;
		if ((await ctx.ui.select(question, ["Keep it", "Propose a new one"])) !== "Propose a new one") return;
	}
	const steps = await missing(new BoatCli());
	if (steps.length > 0) say(ctx, `You can do this while the agent reads the repository:\n${steps.map((step) => `  ${step}`).join("\n")}`);

	const model = ["--provider", ctx.model.provider, "--model", ctx.model.id, "--thinking", pi.getThinkingLevel()];
	const proposal = await withProgress(ctx, (signal, progress) =>
		withSnapshot(root, head, signal, (folder) => investigate(folder, investigateTask(notes), model, signal, progress)),
	).catch(
		(error: unknown) => {
			if (error instanceof Cancelled) return undefined;
			throw error;
		},
	);
	if (!proposal) {
		say(ctx, "Cancelled, nothing was written.");
		return;
	}

	const files: Record<string, string> = {
		[SCRIPT]: `${proposal.setupScript.trimEnd()}\n`,
		...(proposal.compose === undefined ? {} : { [COMPOSE]: `${proposal.compose.trimEnd()}\n` }),
		[CONFIG]: `${JSON.stringify({ ...project, setup: SCRIPT }, null, "\t")}\n`,
	};
	const names = Object.keys(files);
	refuseLinks(root, names);
	const replaced = names.filter((name) => existsSync(path.join(root, name)));
	say(ctx, `The agent's report; nothing was run yet:\n\n${proposal.report.trim()}`);
	const question = `Write ${names.join(", ")}?${replaced.length > 0 ? `\nThis replaces ${replaced.join(", ")}.` : ""}`;
	for (;;) {
		const choice = await ctx.ui.select(question, ["Show the files", "Write them", "Cancel"]);
		if (choice === "Write them") break;
		if (choice !== "Show the files") {
			say(ctx, "Nothing was written.");
			return;
		}
		const shown = Object.entries(files).map(([name, text]) => `===== ${name}\n\n${text}`);
		await ctx.ui.editor("The proposed files; changes made here are ignored", shown.join("\n"));
	}
	refuseLinks(root, names);
	for (const [name, text] of Object.entries(files)) {
		await mkdir(path.dirname(path.join(root, name)), { recursive: true });
		await writeFile(path.join(root, name), text, name === SCRIPT ? { mode: 0o755 } : {});
	}

	let committed = false;
	const commit = await ctx.ui.select("Commit these files? The VM only gets what is committed.", ["Commit them", "Not now"]);
	if (commit === "Commit them") {
		try {
			await git(root, ["add", "--", ...names]);
			await git(root, ["commit", "-q", "-m", "Set up the repository for boat", "--", ...names]);
			committed = true;
		} catch (error) {
			say(ctx, `The files are written but not committed: ${(error as Error).message}`, "warning");
		}
	}
	const next = [
		...(committed ? [] : [`Commit ${names.join(", ")}`]),
		...(await missing(new BoatCli())),
		"Quit pi and start it again with: pi --boat",
	];
	say(
		ctx,
		`${committed ? "The setup is committed." : "The setup is written."} Next:\n${next.map((step, index) => `  ${index + 1}. ${step}`).join("\n")}\n` +
			"The first start creates the VM and runs the script. If it fails, the agent can repair it there.",
	);
}
