// No imports but types: the guards have to be in place also when the implementation fails to load.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Guards } from "../src/main.ts";

const HOST_CAPABLE = /^(?:read|write|edit|bash|powershell|grep|find|ls|subagent.*|ctx_execute|ctx_batch|ctx_index|ctx_upgrade)$/;

export default async function piBoat(pi: ExtensionAPI): Promise<void> {
	pi.registerFlag("boat", { description: "Run tools in a boat VM", type: "boolean" });
	pi.registerFlag("boat-yes", { description: "Upload to the boat VM without asking; implies --boat", type: "boolean" });

	let guards: Guards | undefined;
	let failure = "it is still loading";
	const reason = () => `pi-boat failed to load, and nothing runs on your machine instead: ${failure}`;
	const marked = (ctx: ExtensionContext) =>
		ctx.sessionManager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "boat");
	const flagged = () => pi.getFlag("boat") === true || pi.getFlag("boat-yes") === true;
	const isBoatSession = (ctx: ExtensionContext) => flagged() || marked(ctx);

	pi.on("session_start", async (event, ctx) => {
		// A file next to each boat session file: pi writes the session itself only once the model has answered,
		// so for `/new` and fork the previous session may not be readable.
		const fs = process.getBuiltinModule("node:fs");
		const inherited =
			(event.reason === "new" || event.reason === "fork") &&
			event.previousSessionFile !== undefined &&
			fs.existsSync(`${event.previousSessionFile}.boat`);
		if (!inherited && !isBoatSession(ctx)) return;
		if (!marked(ctx)) pi.appendEntry("boat", { version: 1 });
		if (guards) await guards.start(ctx, event.reason);
		else ctx.ui.notify(reason(), "error");
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		fs.mkdirSync(process.getBuiltinModule("node:path").dirname(file), { recursive: true });
		fs.writeFileSync(`${file}.boat`, "", { mode: 0o600 });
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
