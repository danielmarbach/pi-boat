import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import initHelper, { proposalProblem, staysInside } from "../../src/init-helper.ts";

test("a path has to exist as written and end inside, also through links", () => {
	const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-boat-test-")));
	try {
		const root = path.join(directory, "repo");
		mkdirSync(path.join(root, "inside"), { recursive: true });
		writeFileSync(path.join(directory, "secret"), "");
		writeFileSync(path.join(root, "inside", "file"), "");
		symlinkSync("../secret", path.join(root, "@x"));
		symlinkSync("..", path.join(root, "a b"));
		symlinkSync("..", path.join(root, "it’s"));
		symlinkSync("inside", path.join(root, "alias"));
		for (const file of [undefined, ".", "inside/file", "alias/file", path.join(root, "inside")]) assert.equal(staysInside(root, root, file), true, file);
		for (const file of ["@x", "a b/secret", "a\u00a0b/secret", "it's/secret", "it’s", "..", "/", "~", "~/x", "file:///", "missing", 5, null]) {
			assert.equal(staysInside(root, root, file), false, String(file));
		}
	} finally {
		rmSync(directory, { recursive: true });
	}
});

test("a proposal is shown as it is written", () => {
	const good = { setupScript: "#!/usr/bin/env bash\n\ttrue\n", report: "ok" };
	assert.equal(proposalProblem(good), undefined);
	for (const bad of ["true", "#!/bin/sh\r\n", "#!/bin/sh\u2028x", "#!/bin/sh\u202ex", "#!/bin/sh\u200bx", "#!/bin/sh\u001b[2J", 5]) {
		assert.notEqual(proposalProblem({ ...good, setupScript: bad }), undefined, String(bad));
	}
	for (const bad of [undefined, null, 5, {}, { ...good, compose: "" }]) assert.notEqual(proposalProblem(bad), undefined);
});

test("a call that was checked can't be changed by another extension afterwards", () => {
	let check: ((event: object, ctx: object) => unknown) | undefined;
	const pi = {
		on: (_event: string, handler: typeof check) => (check = handler),
		registerTool: () => {},
		getAllTools: () => [{ name: "read", sourceInfo: { source: "builtin" } }, { name: "grep", sourceInfo: { source: "extension" } }],
	};
	process.env.PI_BOAT_INIT_ROOT = import.meta.dirname;
	try {
		initHelper(pi as unknown as ExtensionAPI);
		const ctx = { cwd: import.meta.dirname };
		const input = { path: "init-helper.test.ts" };
		assert.equal(check?.({ toolName: "read", input }, ctx), undefined);
		assert.ok(Object.isFrozen(input));
		for (const toolName of ["grep", "bash", "mcp__x__y"]) assert.equal((check?.({ toolName, input: {} }, ctx) as { block?: boolean }).block, true, toolName);
	} finally {
		delete process.env.PI_BOAT_INIT_ROOT;
	}
});
