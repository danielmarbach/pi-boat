import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import boat from "./main.ts";

/** Loaded into every pi-subagents child of a boat session: connects to the parent's VM, or lets nothing run. */
export default function child(pi: ExtensionAPI): void {
	const guards = boat(pi, { child: true });
	pi.on("session_start", (_event, ctx) => guards.start(ctx));
	pi.on("tool_call", (event, ctx) => guards.toolCall(event, ctx));
	pi.on("user_bash", (event) => guards.userBash(event));
}
