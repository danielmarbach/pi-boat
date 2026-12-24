import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { subagentRefusal } from "../../src/subagents.ts";

describe("pi-subagents calls in a boat session", () => {
	let repo: string;
	before(async () => {
		repo = await realpath(await mkdtemp(path.join(tmpdir(), "pi-boat-test-")));
		await mkdir(path.join(repo, "app"));
		await symlink("/", path.join(repo, "out"));
	});
	after(async () => {
		await rm(repo, { recursive: true, force: true });
	});

	const launch = (input: object) => subagentRefusal("subagent", { agent: "a", task: "t", ...input }, repo, repo);
	const refused = (input: object, key: string) =>
		assert.match(launch(input) ?? "allowed", new RegExp(`"${key.replace(/[[\]]/g, "\\$&")}" is blocked`), JSON.stringify(input));

	test("allows only the tools that act on the VM's children", () => {
		for (const name of ["subagent_status", "subagent_wait", "subagent_stop", "subagents"]) {
			assert.equal(subagentRefusal(name, {}, repo, repo), undefined, name);
		}
		for (const name of ["subagent_workflow", "subagent_resume", "subagent_child_command", "subagent_command", "subagent_something_new"]) {
			assert.match(subagentRefusal(name, {}, repo, repo) ?? "", /blocked in a boat session/, name);
		}
	});

	test("allows a plain launch", () => {
		assert.equal(launch({ model: "m", context: "fork", async: false, worktree: false, output: false, label: "x", cwd: "app" }), undefined);
		assert.equal(launch({ options: { acceptance: false, toolBudget: {}, output: false }, gate: undefined }), undefined);
		assert.equal(launch({ tasks: [{ agent: "a", task: "t", cwd: path.join(repo, "app") }] }), undefined);
	});

	test("names the field it blocks, also an unknown one", () => {
		for (const key of ["gate", "machine", "sessionDir", "chain", "share", "somethingNew"]) refused({ [key]: "x" }, key);
		for (const key of ["gate", "machine", "sessionDir", "chain", "share", "worktree", "somethingNew"]) {
			refused({ options: { [key]: true } }, `options.${key}`);
		}
		refused({ worktree: true }, "worktree");
		refused({ output: "out.md" }, "output");
		refused({ acceptance: { level: "verified" } }, "acceptance");
		refused({ options: { acceptance: "verified" } }, "options.acceptance");
		refused({ options: { output: "out.md" } }, "options.output");
		refused({ options: "gate" }, "options");
		refused({ tasks: "x" }, "tasks");
		refused({ tasks: [{ agent: "a", task: "t", output: "o" }] }, "tasks[0].output");
		refused({ tasks: [{ agent: "a", task: "t", gate: "g" }] }, "tasks[0].gate");
	});

	test("keeps every child's folder inside the repository", () => {
		for (const cwd of ["..", "/etc", "~", "~/x", "out", "out/etc", "file:///etc", 1]) refused({ cwd }, "cwd");
		refused({ tasks: [{ agent: "a", task: "t", cwd: "../.." }] }, "tasks[0].cwd");
		refused({ cwd: "app", tasks: [{ agent: "a", task: "t", cwd: "../.." }] }, "tasks[0].cwd");
	});
});
