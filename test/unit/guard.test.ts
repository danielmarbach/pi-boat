import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { guardToolCall } from "../../src/guard.ts";
import type { BoatSession } from "../../src/session.ts";

const pi = { getAllTools: () => [] } as unknown as ExtensionAPI;
const session = { exclude: [], live: () => ({ binding: { repoPath: "/repo" } }) } as unknown as BoatSession;
const call = (toolName: string) => guardToolCall(pi, session, { toolName, input: {} } as ToolCallEvent, "/repo");

describe("the tool guard", () => {
	test("blocks powershell, whoever provides it", () => {
		assert.deepEqual(call("powershell"), {
			block: true,
			reason: "powershell is blocked in a boat session: the VM runs Linux, use bash",
		});
	});

	test("leaves tools alone that do not act on a machine", () => {
		assert.equal(call("codemode"), undefined);
	});
});
