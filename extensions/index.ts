// No imports but types: the guards have to be in place also when the implementation fails to load.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Guards } from "../src/main.ts";

const HOST_CAPABLE = /^(?:read|write|edit|bash|powershell|grep|find|ls|subagent.*|ctx_execute|ctx_batch|ctx_index|ctx_upgrade)$/;

export default async function piBoat(pi: ExtensionAPI): Promise<void> {
	pi.registerFlag("boat", { description: "Run tools in a boat VM", type: "boolean" });
	pi.registerFlag("boat-yes", { description: "Upload to the boat VM without asking", type: "boolean" });

	let guards: Guards | undefined;
	let failure = "it is still loading";
	const reason = () => `pi-boat failed to load, and nothing runs on your machine instead: ${failure}`;
	const isBoatSession = (ctx: ExtensionContext) =>
		pi.getFlag("boat") === true ||
		ctx.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "boat");

	pi.on("session_start", async (_event, ctx) => {
		if (!isBoatSession(ctx)) return;
		if (guards) await guards.start(ctx);
		else ctx.ui.notify(reason(), "error");
	});
	pi.on("tool_call", (event, ctx) => {
		if (!isBoatSession(ctx)) return;
		if (guards) return guards.toolCall(event, ctx);
		return HOST_CAPABLE.test(event.toolName) ? { block: true, reason: reason() } : undefined;
	});
	pi.on("user_bash", (event, ctx) => {
		if (!isBoatSession(ctx)) return;
		return guards?.userBash(event) ?? { result: { output: reason(), exitCode: 1, cancelled: false, truncated: false } };
	});

	try {
		guards = (await import("../src/main.ts")).default(pi);
	} catch (error) {
		failure = (error as Error).message.split("\n")[0] ?? "unknown error";
	}
}
