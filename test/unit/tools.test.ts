import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { boatTools, type ToolHost, userBashOperations, vmPath } from "../../src/tools.ts";
import { imageMimeType } from "../../src/vm-operations.ts";

const host: ToolHost = {
	link: () => Promise.reject(new Error("no VM in this test")),
	stopped: () => Promise.resolve(undefined),
	skills: () => [],
	autoResizeImages: () => true,
	status: () => {},
};

describe("the tools without a VM", () => {
	let directory: string;
	before(async () => {
		directory = await mkdtemp(path.join(tmpdir(), "pi-boat-test-"));
		initTheme("dark", false);
	});
	after(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test("showing an edit call reads nothing from this machine", async () => {
		const file = path.join(directory, "host.txt");
		await writeFile(file, "host secret\n");
		const edit = boatTools(host, directory).find((tool) => tool.name === "edit");
		const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
		const args = { path: file, edits: [{ oldText: "host secret", newText: "x" }] };
		let redrawn = false;
		const component = edit?.renderCall?.(args as never, theme as never, {
			args,
			argsComplete: true,
			state: {},
			cwd: directory,
			invalidate: () => (redrawn = true),
		} as never);
		// The built-in renderer reads the file for a preview and redraws when it has it.
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(redrawn, false);
		assert.doesNotMatch(component?.render(200).join("\n") ?? "", /secret/);
		assert.equal(edit?.renderShell, "default");
	});

	test("refuse to run when there is no VM, instead of running here", async () => {
		const tools = boatTools(host, directory);
		for (const tool of tools) {
			const params = { command: "true", path: "x", content: "x", pattern: "x", edits: [{ oldText: "a", newText: "b" }] };
			await assert.rejects(
				async () => tool.execute("id", params as never, undefined, undefined, { cwd: directory } as never),
				/no VM in this test/,
				tool.name,
			);
		}
	});

	test("errors and diffs from the VM can't steer the terminal", async () => {
		const hostile = "x\u001b]52;c;eA==\u0007\u009b2J";
		const failing: ToolHost = { ...host, link: () => Promise.reject(new Error(hostile)) };
		const tools = boatTools(failing, directory);
		for (const tool of tools.filter((tool) => tool.name !== "bash")) {
			const params = { path: "x", content: "x", pattern: "x", edits: [{ oldText: "a", newText: "b" }] };
			await assert.rejects(
				async () => tool.execute("id", params as never, undefined, undefined, { cwd: directory } as never),
				{ message: "x<U+001B>]52;c;eA==<U+0007><U+009B>2J" },
				tool.name,
			);
		}
		await assert.rejects(
			userBashOperations(failing, "true").exec("true", directory, { onData: () => {} }),
			{ message: "x<U+001B>]52;c;eA==<U+0007><U+009B>2J" },
		);

		const edit = tools.find((tool) => tool.name === "edit");
		const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
		const rendered = (result: object, isError: boolean) =>
			edit?.renderResult?.(result as never, {} as never, theme as never, { isError } as never).render(200).join("\n") ?? "";
		for (const output of [
			rendered({ content: [{ type: "text", text: hostile }] }, true),
			rendered({ content: [], details: { diff: `+1 ${hostile}` } }, false),
		]) {
			assert.match(output, /<U\+001B>\]52/);
			assert.doesNotMatch(output, /\u001b\]|\u0007|\u009b/);
		}
	});

	test("~ is the VM's home, except for a skill document of this machine", () => {
		const skill = { name: "s", baseDir: path.join(homedir(), "s"), filePath: path.join(homedir(), "s", "SKILL.md") };
		assert.equal(vmPath("~/notes", "/home/user", [skill]), "/home/user/notes");
		assert.equal(vmPath("~", "/home/user", []), "/home/user");
		assert.equal(vmPath("~/s/SKILL.md", "/home/user", [skill]), "~/s/SKILL.md");
		assert.equal(vmPath("a/~b", "/home/user", []), "a/~b");
	});

	test("tells images by their first bytes", () => {
		const bytes = (text: string) => Buffer.from(text, "latin1");
		assert.equal(imageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
		assert.equal(imageMimeType(bytes("GIF89a")), "image/gif");
		assert.equal(imageMimeType(bytes("RIFF....WEBP")), "image/webp");
		assert.equal(imageMimeType(bytes("BM, the initials of the author, wrote this")), null);
		assert.equal(imageMimeType(bytes("plain text")), null);
	});
});
