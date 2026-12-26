// Loaded into the helper pi of `/boat init`, which runs on the user's machine: it can read the repository and propose
// files, nothing else. `--tools` alone is not enough, it leaves the tools of MCP servers.
import { realpathSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { printable } from "./commits.ts";
import { isInside } from "./repo.ts";

export const PROPOSE = "propose_setup";
export const HELPER_TOOLS = ["read", "grep", "find", "ls", PROPOSE];

export interface Proposal {
	setupScript: string;
	compose?: string;
	report: string;
}

const MAX_CHARS = 100_000;

/** Why `value` is not a proposal that can be shown and written. */
export function proposalProblem(value: unknown): string | undefined {
	const { setupScript, compose, report } = (value ?? {}) as Record<string, unknown>;
	for (const [name, text] of Object.entries({ setupScript, report, ...(compose === undefined ? {} : { compose }) })) {
		if (typeof text !== "string" || text.trim() === "") return `${name} must be text`;
		if (text.length > MAX_CHARS) return `${name} is too long`;
		// What the user sees has to be what is written.
		if (/[^\P{C}\n\t]/u.test(text) || printable(text) !== text) return `${name} contains control or invisible characters`;
	}
	if (!(setupScript as string).startsWith("#!")) return "setupScript must start with #!/usr/bin/env bash";
	return undefined;
}

/** Whether a tool's path exists and stays in the folder, also through symbolic links. */
export function staysInside(root: string, cwd: string, file: unknown): boolean {
	if (file === undefined) return true;
	if (typeof file !== "string") return false;
	if (file.startsWith("~") || file.startsWith("file:")) return false;
	try {
		return isInside(realpathSync(root), realpathSync(path.resolve(cwd, file)));
	} catch {
		// pi looks for other spellings of a name that doesn't exist, and those would go unchecked.
		return false;
	}
}

export default function initHelper(pi: ExtensionAPI): void {
	const root = process.env.PI_BOAT_INIT_ROOT;
	pi.on("tool_call", (event, ctx) => {
		if (!HELPER_TOOLS.includes(event.toolName)) return { block: true, reason: `Only ${HELPER_TOOLS.join(", ")} can be used here` };
		if (event.toolName === PROPOSE) return undefined;
		if (pi.getAllTools().find((tool) => tool.name === event.toolName)?.sourceInfo.source !== "builtin") {
			return { block: true, reason: `Another extension replaced ${event.toolName}, so it can't be used here` };
		}
		const { path: file } = event.input as { path?: unknown };
		if (root === undefined || !staysInside(root, ctx.cwd, file)) {
			return { block: true, reason: "Only existing files of the repository can be read here" };
		}
		// Handlers of other extensions run after this one, on the same object.
		Object.freeze(event.input);
		return undefined;
	});
	const text = (description: string) => ({ type: "string", description });
	pi.registerTool({
		name: PROPOSE,
		label: "Propose the setup",
		description: "Hand over the complete setup files and the report. Call it once, at the end.",
		parameters: {
			type: "object",
			properties: {
				setupScript: text("The complete .boat/setup.sh"),
				compose: text("The complete .boat/compose.yaml, only if the setup script starts it"),
				report: text("The report, as plain text"),
			},
			required: ["setupScript", "report"],
			additionalProperties: false,
		} as unknown as ToolDefinition["parameters"],
		async execute(_id, params) {
			const problem = proposalProblem(params);
			if (problem !== undefined) throw new Error(problem);
			return { content: [{ type: "text", text: "Received. You are done." }], details: params };
		},
	});
}
