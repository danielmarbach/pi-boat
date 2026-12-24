import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isInside } from "./repo.ts";

const CHILD_EXTENSION = fileURLToPath(new URL("./child.ts", import.meta.url));

interface Registration {
	dispose(): void;
}

/**
 * Make every pi-subagents child load `child.ts`, and refuse launches that cannot load it.
 * Nothing to do when pi-subagents is not loaded.
 */
export async function requireChildExtension(pi: ExtensionAPI, sessionId: string): Promise<Registration | undefined> {
	// Its commands launch children too, also when `--tools` leaves its tools out.
	const source =
		pi.getAllTools().find((tool) => tool.name === "subagent" || tool.name.startsWith("subagent_"))?.sourceInfo.path ??
		pi.getCommands().find((command) => command.source === "extension" && command.name.startsWith("subagents"))?.sourceInfo.path;
	if (source === undefined) return undefined;
	try {
		const api = createRequire(source).resolve("pi-subagents/required-child-extensions");
		const { registerRequiredChildExtensions } = await import(pathToFileURL(api).href);
		return registerRequiredChildExtensions({
			sessionId,
			extensions: [{ id: "pi-boat", path: CHILD_EXTENSION }],
			requireForAllRunners: true,
		}) as Registration;
	} catch (error) {
		throw new Error(`Subagents could not be made to run in the VM (${source}): ${(error as Error).message}`);
	}
}

// Everything else whose name starts with "subagent" is blocked, so that new tools are blocked until looked at.
const ALLOWED_TOOLS = new Set([
	"subagent",
	"subagents",
	"subagent_agents",
	"subagent_status",
	"subagent_steer",
	"subagent_stop",
	"subagent_wait",
	"subagent_reply",
	"subagent_spawn_budget",
	"subagent_dismiss",
]);

type Allow = (value: unknown) => boolean;

const any: Allow = () => true;
const off: Allow = (value) => value === false || value === "false";

/** The fields of a launch that cannot run a command, write a file, place a child or publish anything on the host. */
const LAUNCH: Record<string, Allow> = {
	agent: any,
	task: any,
	tasks: any,
	cwd: any,
	model: any,
	context: any,
	label: any,
	timeoutMs: any,
	async: any,
	options: any,
	worktree: off,
	output: off,
	acceptance: off,
};

const TASK: Record<string, Allow> = { agent: any, task: any, cwd: any, model: any, label: any, output: off };

const OPTIONS: Record<string, Allow> = {
	agentScope: any,
	checkpointBeforeDeadlineMs: any,
	control: any,
	fast: any,
	globalConcurrencyLimit: any,
	includeProgress: any,
	maxOutput: any,
	outputSchema: any,
	skill: any,
	toolBudget: any,
	toolTimeoutMs: any,
	usageBudget: any,
	acceptance: off,
	artifacts: off,
	output: off,
	worktree: off,
};

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function refusedKey(value: Record<string, unknown>, allowed: Record<string, Allow>, prefix: string): string | undefined {
	const found = Object.entries(value).find(
		([key, field]) => field !== undefined && field !== null && !(Object.hasOwn(allowed, key) && (allowed[key] as Allow)(field)),
	);
	return found ? `${prefix}${found[0]}` : undefined;
}

/** The folder a launch names, or why it is refused. pi-subagents expands `~` to this machine's home. */
function folderInRepository(repoPath: string, base: string, cwd: unknown): string | undefined {
	if (typeof cwd !== "string" || cwd.startsWith("~") || cwd.startsWith("file:")) return undefined;
	const resolved = path.resolve(base, cwd);
	let real = resolved;
	try {
		real = realpathSync(resolved);
	} catch {
		// A folder that does not exist can't lead anywhere else.
	}
	return isInside(repoPath, resolved) && isInside(repoPath, real) ? resolved : undefined;
}

function refusedLaunch(input: Record<string, unknown>, cwd: string, repoPath: string): string | undefined {
	const key = refusedKey(input, LAUNCH, "");
	if (key) return key;
	const base = input.cwd === undefined || input.cwd === null ? cwd : folderInRepository(repoPath, cwd, input.cwd);
	if (base === undefined) return "cwd";
	const { options, tasks } = input;
	if (options !== undefined && options !== null) {
		if (!isObject(options)) return "options";
		const refused = refusedKey(options, OPTIONS, "options.");
		if (refused) return refused;
	}
	if (tasks !== undefined && tasks !== null) {
		if (!Array.isArray(tasks)) return "tasks";
		for (const [index, task] of tasks.entries()) {
			if (!isObject(task)) return `tasks[${index}]`;
			const refused = refusedKey(task, TASK, `tasks[${index}].`);
			if (refused) return refused;
			if (task.cwd !== undefined && task.cwd !== null && folderInRepository(repoPath, base, task.cwd) === undefined) {
				return `tasks[${index}].cwd`;
			}
		}
	}
	return undefined;
}

/** Why a call of a pi-subagents tool is blocked: it could act on this machine instead of the VM. */
export function subagentRefusal(name: string, input: unknown, cwd: string, repoPath: string): string | undefined {
	if (!ALLOWED_TOOLS.has(name)) return `${name} is blocked in a boat session: it can run commands or write files on your machine`;
	if (name !== "subagent") return undefined;
	const refused = isObject(input) ? refusedLaunch(input, cwd, repoPath) : "input";
	if (refused === undefined) return undefined;
	return `subagent: "${refused}" is blocked in a boat session: it can act on your machine instead of the VM. Launch without it.`;
}
