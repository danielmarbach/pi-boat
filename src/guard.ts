import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { matchesGlob } from "./config.ts";
import { isInside } from "./repo.ts";
import type { BoatSession } from "./session.ts";
import { subagentRefusal } from "./subagents.ts";

const PACKAGE_ROOT = realpathSync(fileURLToPath(new URL("..", import.meta.url)));

const REPLACED = new Set(["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"]);

/** Why the tool that would run is not ours, checked on every call since another extension can register at any time. */
function foreignOwner(pi: ExtensionAPI, name: string): string | undefined {
	const source = pi.getAllTools().find((tool) => tool.name === name)?.sourceInfo;
	if (!source) return `"${name}" is not provided by pi-boat`;
	try {
		if (isInside(PACKAGE_ROOT, realpathSync(source.path))) return undefined;
	} catch {
		// A tool without a file, such as a built-in, is not ours either.
	}
	return `"${name}" is provided by ${source.source} (${source.path}), not by pi-boat, so it would run on your machine. Remove that package or turn its tool off.`;
}

export function guardToolCall(
	pi: ExtensionAPI,
	session: BoatSession,
	event: ToolCallEvent,
	cwd: string,
): ToolCallEventResult | undefined {
	const block = (reason: string) => ({ block: true, reason });
	const name = event.toolName;
	if (matchesGlob(session.exclude, name)) return block(`${name} is blocked in a boat session`);
	const replaced = REPLACED.has(name);
	const subagent = name.startsWith("subagent");
	if (!replaced && !subagent) return undefined;
	const live = session.live();
	if (!live) return block(`pi-boat is not ready: ${session.failure} (/boat retry tries again)`);
	if (subagent) {
		const refusal = subagentRefusal(name, event.input, cwd, live.binding.repoPath);
		return refusal === undefined ? undefined : block(refusal);
	}
	if (name === "powershell") return block("powershell is blocked in a boat session: the VM runs Linux, use bash");
	const owner = foreignOwner(pi, name);
	return owner === undefined ? undefined : block(owner);
}
