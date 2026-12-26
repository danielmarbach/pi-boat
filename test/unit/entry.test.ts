import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piBoat from "../../extensions/index.ts";

test("--boat-yes alone makes a boat session, so nothing runs on this machine", async () => {
	for (const [flag, blocked] of [["boat", true], ["boat-yes", true], ["other", false]] as const) {
		const handlers = new Map<string, (event: object, ctx: object) => unknown>();
		const pi = {
			registerFlag: () => {},
			registerCommand: () => {},
			getFlag: (name: string) => name === flag,
			on: (event: string, handler: (event: object, ctx: object) => unknown) => handlers.set(event, handler),
		};
		await piBoat(pi as unknown as ExtensionAPI);
		const ctx = { sessionManager: { getEntries: () => [] } };
		const result = await handlers.get("tool_call")?.({ toolName: "bash", input: {} }, ctx);
		assert.equal((result as { block?: boolean } | undefined)?.block ?? false, blocked, flag);
	}
});
