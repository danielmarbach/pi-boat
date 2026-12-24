import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withRepoLock } from "../../src/binding.ts";

describe("the lock of a repository", () => {
	let agentDir: string;
	before(async () => {
		agentDir = await mkdtemp(path.join(tmpdir(), "pi-boat-test-"));
	});
	after(async () => {
		await rm(agentDir, { recursive: true, force: true });
	});
	const never = new AbortController().signal;
	const files = () => readdir(path.join(agentDir, "boat", "repos"));

	test("lets one at a time run, and others of other repositories meanwhile", async () => {
		const order: string[] = [];
		const job = (name: string, repo: string) =>
			withRepoLock(agentDir, repo, never, async () => {
				order.push(`${name} in`);
				await delay(300);
				order.push(`${name} out`);
			});
		const first = job("first", "/repo");
		await delay(50);
		await Promise.all([first, job("second", "/repo"), job("elsewhere", "/other")]);
		assert.deepEqual(
			order.filter((entry) => !entry.startsWith("elsewhere")),
			["first in", "first out", "second in", "second out"],
		);
		assert.ok(order.indexOf("elsewhere in") < order.indexOf("first out"));
		assert.deepEqual(await files(), []);
	});

	test("is released after a failure, and a waiter can give up without taking it", async () => {
		await assert.rejects(withRepoLock(agentDir, "/repo", never, async () => Promise.reject(new Error("failed"))), /failed/);
		const release = Promise.withResolvers<void>();
		const holder = withRepoLock(agentDir, "/repo", never, () => release.promise);
		await delay(50);
		let ran = false;
		const waiter = withRepoLock(agentDir, "/repo", AbortSignal.timeout(300), async () => {
			ran = true;
		});
		await assert.rejects(waiter);
		assert.equal(ran, false);
		assert.equal((await files()).some((file) => file.endsWith(".lock")), true);
		release.resolve();
		await holder;
		assert.deepEqual(await files(), []);
	});

	test("is taken over from a process that is gone", async () => {
		let lockFile = "";
		await withRepoLock(agentDir, "/repo", never, async () => {
			lockFile = (await files()).find((file) => file.endsWith(".lock")) as string;
		});
		const gone = spawnSync(process.execPath, ["-e", ""]).pid;
		await writeFile(path.join(agentDir, "boat", "repos", lockFile), String(gone));
		assert.equal(await withRepoLock(agentDir, "/repo", AbortSignal.timeout(5000), async () => "ran"), "ran");
	});
});
