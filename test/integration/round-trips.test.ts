import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { VmLink } from "../../src/link.ts";
import { parseEndpoint } from "../../src/ssh.ts";
import { boatTools } from "../../src/tools.ts";
import { VmFixture } from "../fixture/job-fixture.ts";

/** Requests nobody waits for: they are sent right behind the one that started the work. */
const NOT_AWAITED = new Set(["processCloseStdin", "close"]);

describe("requests a tool call costs", () => {
	let vm: VmFixture;
	let link: VmLink;
	let requests: string[] = [];

	before(async () => {
		vm = await VmFixture.start();
		link = new VmLink(vm.cli, {
			vmId: vm.id,
			endpoint: parseEndpoint(await vm.cli.info(vm.id)),
			identityFile: path.join(vm.directory, "key", "id_ed25519"),
			knownHostsFile: path.join(vm.directory, "known_hosts"),
			bootId: vm.bootId,
		});
		const send = link.connection.request.bind(link.connection);
		link.connection.request = (op, json, options) => {
			requests.push(op);
			return send(op, json, options);
		};
	});
	after(async () => {
		await link.close();
		await vm.close();
	});

	const call = async (name: string, params: object) => {
		const tools = boatTools(
			{ link: async () => link, stopped: async () => undefined, skills: () => [], autoResizeImages: () => true, status: () => {} },
			"/home/user",
		);
		const tool = tools.find((candidate) => candidate.name === name);
		assert.ok(tool);
		requests = [];
		const context = { cwd: "/home/user" } as ExtensionContext;
		const result = await tool.execute("id", params as never, undefined, undefined, context as never);
		return {
			text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
			requests,
			awaited: requests.filter((op) => !NOT_AWAITED.has(op)),
		};
	};

	test("a short bash command costs one round trip after the first", async () => {
		await call("bash", { command: "true" });
		for (const command of ["echo one", "false", "echo $((1 + 1))"]) {
			assert.deepEqual((await call("bash", { command })).requests, ["process", "processCloseStdin"], command);
		}
	});

	test("reading a small file costs two, also with ~", async () => {
		await call("write", { path: "small.txt", content: "small\n" });
		for (const file of ["small.txt", "~/small.txt", "/etc/hostname"]) {
			const read = await call("read", { path: file });
			assert.deepEqual(read.awaited, ["open", "pread"], file);
		}
		assert.equal((await call("read", { path: "small.txt" })).text, "small\n");
	});

	test("the other tools stay within a few", async () => {
		assert.deepEqual((await call("write", { path: "a/b.txt", content: "x" })).awaited, ["write"]);
		assert.deepEqual((await call("edit", { path: "a/b.txt", edits: [{ oldText: "x", newText: "y" }] })).awaited, ["open", "pread", "write"]);
		assert.deepEqual((await call("ls", { path: "a" })).awaited, ["process"]);
		assert.deepEqual((await call("grep", { pattern: "y", path: "a" })).awaited, ["process"]);
		assert.deepEqual((await call("find", { pattern: "*.txt", path: "a" })).awaited, ["process", "process"]);
	});

	test("a file over one read is streamed whole", async () => {
		await call("bash", { command: "printf '%099d\\n' $(seq 0 19999) > big.txt" });
		const read = await call("read", { path: "big.txt", offset: 19999 });
		assert.equal(read.text, `${"19998".padStart(99, "0")}\n${"19999".padStart(99, "0")}\n`);
		assert.ok(read.awaited.length > 2);
		const big = "é".repeat(700_000);
		await call("write", { path: "written.txt", content: big });
		assert.equal((await call("bash", { command: "wc -c < written.txt" })).text, "1400000\n");
	});
});
