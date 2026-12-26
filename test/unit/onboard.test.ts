import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { gitRefusesBare, writeSnapshot } from "../../src/onboard.ts";

describe("the copy that the helper of /boat init reads", () => {
	let directory: string;
	let repo: string;
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
	const write = (file: string, content: string | Buffer) => {
		mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
		writeFileSync(path.join(repo, file), content);
	};
	const snapshot = async () => {
		git(repo, "add", "-A", "-f");
		git(repo, "commit", "-q", "-m", "files");
		const copy = path.join(directory, "copy");
		await writeSnapshot(repo, "HEAD", copy, path.join(directory, "index"), new AbortController().signal);
		return copy;
	};
	beforeEach(() => {
		directory = mkdtempSync(path.join(tmpdir(), "pi-boat-test-"));
		repo = path.join(directory, "repo");
		mkdirSync(repo);
		git(repo, "init", "-q");
	});
	afterEach(() => rmSync(directory, { recursive: true }));

	test("has the committed contents byte for byte, over several batches, without links and large files", async () => {
		const big = Array.from({ length: 20 }, (_, index) => Buffer.alloc(1024 * 1024, `${index} \n\0`));
		for (const [index, content] of big.entries()) write(`big/${index}`, content);
		write("over", Buffer.alloc(1024 * 1024 + 1));
		write("empty", "");
		write("odd \n\tname", "no newline");
		symlinkSync("..", path.join(repo, "link"));
		const copy = await snapshot();
		assert.deepEqual(readdirSync(copy).sort(), ["big", "empty", "odd \n\tname"]);
		for (const [index, content] of big.entries()) assert.ok(content.equals(readFileSync(path.join(copy, "big", String(index)))), String(index));
		assert.equal(readFileSync(path.join(copy, "odd \n\tname"), "utf8"), "no newline");
		assert.equal(readFileSync(path.join(copy, "empty"), "utf8"), "");
	});

	test("is no git repository, whatever is committed, so git in it runs nothing", async () => {
		const ran = path.join(directory, "ran");
		for (const folder of ["", "sub/"]) {
			write(`${folder}HEAD`, "ref: refs/heads/main\n");
			write(`${folder}objects/info/keep`, "");
			write(`${folder}refs/heads/keep`, "");
			write(`${folder}config`, `[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch ${ran}; false"\n`);
		}
		const copy = await snapshot();
		for (const folder of [copy, path.join(copy, "sub")]) assert.throws(() => git(folder, "status"), /not a git repository/);
		assert.equal(existsSync(ran), false);
	});

	test("runs git with a setting that refuses such folders, should one get there", () => {
		const ran = path.join(directory, "ran");
		const bare = path.join(directory, "bare");
		mkdirSync(path.join(bare, "objects"), { recursive: true });
		mkdirSync(path.join(bare, "refs"));
		writeFileSync(path.join(bare, "HEAD"), "ref: refs/heads/main\n");
		writeFileSync(path.join(bare, "config"), `[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch ${ran}; false"\n`);
		assert.throws(
			() => execFileSync("git", ["-C", bare, "status"], { env: { ...env, ...gitRefusesBare() }, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }),
			/cannot use bare repository/,
		);
		assert.equal(existsSync(ran), false);
	});

	test("skips an object that is missing, and keeps the others right", async () => {
		write("a", "first");
		write("b", "second");
		write("c", "third");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "files");
		const id = git(repo, "rev-parse", "HEAD:b").trim();
		unlinkSync(path.join(repo, ".git", "objects", id.slice(0, 2), id.slice(2)));
		const copy = path.join(directory, "copy");
		await writeSnapshot(repo, "HEAD", copy, path.join(directory, "index"), new AbortController().signal);
		assert.deepEqual(readdirSync(copy).sort(), ["a", "c"]);
		assert.equal(readFileSync(path.join(copy, "c"), "utf8"), "third");
	});
});
