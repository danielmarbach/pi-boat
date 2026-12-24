import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { inspectRepo } from "../../src/repo.ts";

describe("checkouts that are not used", () => {
	let directory: string;
	before(async () => {
		directory = await realpath(await mkdtemp(path.join(tmpdir(), "pi-boat-test-")));
	});
	after(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test("outside a repository, and in a temporary folder", async () => {
		await assert.rejects(inspectRepo(directory), /Not a git repository/);
		execFileSync("git", ["-C", directory, "init", "-q"]);
		await assert.rejects(inspectRepo(directory), /temporary folder/);
	});
});
