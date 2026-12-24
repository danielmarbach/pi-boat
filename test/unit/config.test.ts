import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ConfigError, DEFAULT_EXCLUDE, loadConfig, matchesGlob, parseConfig } from "../../src/config.ts";

describe("parseConfig", () => {
	const rejects = (text: string, message: RegExp, scope: "user" | "project" = "project") =>
		assert.throws(() => parseConfig(text, "boat.json", scope), (error) => error instanceof ConfigError && message.test(error.message));

	test("accepts every documented key", () => {
		const config = {
			machine: "large",
			leaseMinutes: 60,
			maxRoundTripMs: 80,
			setup: ".boat/setup.sh",
			skills: ["name", "glob-*"],
			exclude: ["mcp__server__*"],
		};
		assert.deepEqual(parseConfig(JSON.stringify(config), "boat.json", "project"), config);
		assert.deepEqual(parseConfig("{}", "boat.json", "user"), {});
	});

	test("rejects what it doesn't understand", () => {
		rejects("{", /not valid JSON/);
		rejects("[]", /expected a JSON object/);
		rejects("null", /expected a JSON object/);
		rejects('{"leasMinutes": 60}', /unknown key "leasMinutes"/);
		rejects('{"__proto__": 1}', /unknown key "__proto__"/);
		rejects('{"machine": "huge"}', /"machine" must be one of small, default, large, xlarge/);
		for (const value of ['"60"', "14", "43201", "60.5"]) rejects(`{"leaseMinutes": ${value}}`, /"leaseMinutes"/);
		for (const value of ['"60"', "0", "-1", "1e999"]) rejects(`{"maxRoundTripMs": ${value}}`, /"maxRoundTripMs"/);
		rejects('{"skills": "name"}', /"skills" must be an array/);
		rejects('{"exclude": [""]}', /"exclude" must be an array/);
		rejects('{"exclude": [1]}', /"exclude" must be an array/);
	});

	test("keeps the setup script inside the repository", () => {
		for (const setup of ["", "/etc/passwd", "../x.sh", "a/../../x.sh", "-x.sh", ".", "a\nb", 1]) {
			rejects(JSON.stringify({ setup }), /"setup" must be a relative path/);
		}
		rejects('{"setup": "setup.sh"}', /only allowed in the project/, "user");
	});

	test("refuses names and paths that could steer a terminal or forge a line of the approval", () => {
		for (const name of ["a\u001b]52;c;eA==\u0007", "a\nb", "a b", "a\u202eb", "a\u009bb"]) {
			rejects(JSON.stringify({ skills: [name] }), /"skills" must be an array of names/);
			rejects(JSON.stringify({ exclude: [name] }), /"exclude" must be an array of names/);
		}
		for (const setup of ["a\u001bb.sh", "a\u0007.sh", "a\u009b.sh", "a\tb.sh"]) {
			rejects(JSON.stringify({ setup }), /"setup" must be a relative path/);
		}
	});
});

describe("loadConfig", () => {
	let directory: string;
	const loaded = (projectTrusted: boolean) =>
		loadConfig({ repoRoot: path.join(directory, "repo"), agentDir: path.join(directory, "agent"), projectTrusted });
	const load = async (projectTrusted: boolean) => (await loaded(projectTrusted)).config;
	const write = async (file: string, value: unknown) => {
		await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
		await writeFile(path.join(directory, file), typeof value === "string" ? value : JSON.stringify(value));
	};

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), "pi-boat-test-"));
	});
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test("has defaults without any file", async () => {
		assert.deepEqual(await load(true), {
			machine: "default",
			leaseMinutes: 120,
			maxRoundTripMs: 60,
			setup: undefined,
			skills: [],
			exclude: DEFAULT_EXCLUDE,
		});
	});

	test("takes single values from the project and unites lists", async () => {
		await write("agent/boat.json", { machine: "small", maxRoundTripMs: 90, skills: ["a", "b"], exclude: ["x"] });
		await write("repo/.pi/boat.json", { machine: "large", setup: "s.sh", skills: ["b", "c"], exclude: ["y"] });
		assert.deepEqual(await load(true), {
			machine: "large",
			leaseMinutes: 120,
			maxRoundTripMs: 90,
			setup: "s.sh",
			skills: ["a", "b", "c"],
			exclude: [...DEFAULT_EXCLUDE, "x", "y"],
		});
	});

	test("without an approval, leaves out what the project asks to upload or spend", async () => {
		await write("agent/boat.json", { machine: "small", leaseMinutes: 30, skills: ["a"] });
		await write("repo/.pi/boat.json", {
			machine: "xlarge",
			leaseMinutes: 43200,
			maxRoundTripMs: 0.001,
			setup: "s.sh",
			skills: ["*"],
			exclude: ["y"],
		});
		const { unapproved, requested } = await loaded(true);
		assert.deepEqual(unapproved, {
			machine: "small",
			leaseMinutes: 30,
			maxRoundTripMs: 60,
			setup: "s.sh",
			skills: ["a"],
			exclude: [...DEFAULT_EXCLUDE, "y"],
		});
		assert.deepEqual(requested, ["skills", "machine", "leaseMinutes", "maxRoundTripMs"]);

		await write("repo/.pi/boat.json", { machine: "small", skills: ["a"] });
		assert.deepEqual((await loaded(true)).requested, []);
	});

	test("ignores the project file of an untrusted project", async () => {
		await write("repo/.pi/boat.json", "not even JSON");
		assert.equal((await load(false)).machine, "default");
		await assert.rejects(load(true), ConfigError);
	});

	test("names the file that is wrong", async () => {
		await write("agent/boat.json", { nope: true });
		await assert.rejects(load(false), /agent[/\\]boat\.json: unknown key "nope"/);
	});
});

test("globs match whole names and treat only * specially", () => {
	assert.ok(matchesGlob(["mcp__server__*"], "mcp__server__read"));
	assert.ok(matchesGlob(["a", "glob-*"], "glob-x"));
	assert.ok(matchesGlob(["*"], "anything"));
	assert.ok(!matchesGlob(["ctx_batch"], "ctx_batch_execute"));
	assert.ok(!matchesGlob(["a.c"], "abc"));
	assert.ok(!matchesGlob([], "a"));
});
