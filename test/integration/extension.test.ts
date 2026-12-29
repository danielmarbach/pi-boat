import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { PACKAGE, World } from "../fixture/world.ts";

const TOOLS = "read,bash,edit,write,grep,find,ls,codemode";

describe("a boat session", () => {
	let world: World;

	before(async () => {
		world = await World.start({
			config: { skills: ["picked"] },
			// pi puts this in front of every `!` command.
			settings: { shellCommandPrefix: "export PREFIXED=host-shell-prefix" },
		});
		for (const name of ["picked", "other"]) {
			const skill = path.join(world.agentDir, "skills", name);
			world.write(path.join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} skill\n---\n${name} document\n`);
			world.write(path.join(skill, "script.sh"), `#!/bin/sh\necho ${name} script ran\n`);
			chmodSync(path.join(skill, "script.sh"), 0o755);
		}
		world.write(path.join(world.directory, "outside-the-skill"), "host secret behind a link\n");
		symlinkSync(path.join(world.directory, "outside-the-skill"), path.join(world.agentDir, "skills", "picked", "leak"));
		symlinkSync("script.sh", path.join(world.agentDir, "skills", "picked", "alias.sh"));
	});
	after(async () => {
		await world.close();
	});

	test("runs every tool, !, !!, RPC bash and codemode calls in the VM, and leaves the host alone", async () => {
		const pi = world.pi(["--boat", "--tools", TOOLS]);
		const results = await pi.run(
			["bash", { command: "cat sentinel.txt; echo vm > sentinel.txt; uname -n" }],
			["read", { path: "sentinel.txt" }],
			["write", { path: "made/by/write.txt", content: "written in the VM\n" }],
			["edit", { path: "made/by/write.txt", edits: [{ oldText: "written", newText: "edited" }] }],
			["grep", { pattern: "edited in", path: "made" }],
			["find", { pattern: "**/*.txt" }],
			["ls", { path: "made" }],
			["write", { path: path.join(world.directory, "sentinel"), content: "vm\n" }],
			["write", { path: "~/in-home.txt", content: "home\n" }],
			["write", { path: "/etc/pi-boat-test", content: "vm\n" }],
			["codemode", { code: 'const r = await tools.bash({ command: "cat sentinel.txt; echo codemode > codemode.txt" }); return r.output;' }],
		);
		// Index 7 writes next to the repository: whether the VM user may depends on where the host's home is.
		assert.deepEqual(
			results.filter((result, index) => index !== 7 && result.isError).map((result) => result.text.split(":")[0]),
			["EACCES"],
		);
		const text = (index: number) => results[index]?.text ?? "";
		assert.match(text(0), /^host\n/);
		assert.equal(text(1), "vm\n");
		assert.equal(text(4), "by/write.txt:1: edited in the VM");
		assert.equal(text(5), "made/by/write.txt\nsentinel.txt");
		assert.equal(text(6), "by/");
		assert.ok(results.some((result) => result.nested && result.toolName === "bash"), "codemode made a nested call");
		assert.match(results.at(-1)?.text ?? "", /vm/);

		assert.equal((await pi.bash("cat sentinel.txt; echo bang > bang.txt")).output, "vm\n");
		assert.equal((await pi.bash("echo quiet > quiet.txt; echo ${PREFIXED:-clean}", true)).output, "clean\n");
		const [prefixed] = await pi.run(["bash", { command: "echo ${PREFIXED:-clean}" }]);
		assert.equal(prefixed?.text, "clean\n");
		await pi.close();

		assert.equal(world.inVm("cat bang.txt quiet.txt codemode.txt made/by/write.txt"), "bang\nquiet\ncodemode\nedited in the VM\n");
		assert.equal(world.inVm("cat ~/in-home.txt"), "home\n");
		assert.equal(world.read("sentinel.txt"), "host\n");
		assert.equal(world.read(path.join(world.directory, "sentinel")), "host\n");
		for (const file of ["made", "bang.txt", "quiet.txt", "codemode.txt"]) assert.equal(world.read(file), undefined, file);
	});

	test("reads from the host only the skill documents pi loaded, and copies only the selected skill", async () => {
		const pi = world.pi();
		const skills = path.join(world.agentDir, "skills");
		const [picked, other, sibling, settings, leak] = await pi.run(
			["read", { path: path.join(skills, "picked", "SKILL.md") }],
			["read", { path: path.join(skills, "other", "SKILL.md") }],
			["read", { path: path.join(skills, "other", "script.sh") }],
			["read", { path: path.join(world.agentDir, "settings.json") }],
			["read", { path: path.join(skills, "picked", "leak") }],
		);
		assert.match(picked?.text ?? "", /picked document/);
		assert.match(other?.text ?? "", /other document/);
		assert.equal(sibling?.isError, true);
		assert.match(sibling?.text ?? "", /skill other, which is not uploaded: add it to "skills"/);
		assert.equal(settings?.isError, true);
		assert.doesNotMatch(settings?.text ?? "", /shellCommandPrefix/);
		assert.equal(leak?.isError, true);
		assert.doesNotMatch(leak?.text ?? "", /host secret/);
		assert.ok(pi.ui.some((request) => String(request.message).includes("a link out of the skill folder")));
		await pi.close();

		assert.equal(world.inVm(`"${skills}/picked/script.sh"; "${skills}/picked/alias.sh"`), "picked script ran\npicked script ran\n");
		assert.equal(world.inVm(`ls "${skills}"; test -e "${skills}/picked/leak" || echo no leak`), "picked\nno leak\n");
	});

	test("points long output at the log in the VM and keeps no copy on the host", async () => {
		const pi = world.pi();
		const [long, timedOut] = await pi.run(
			["bash", { command: "seq 1 100000" }],
			["bash", { command: "seq 1 100000; sleep 30", timeout: 2 }],
		);
		const logPath = String(long?.details?.fullOutputPath);
		assert.match(logPath, /^\/home\/user\/\.pi-boat\//);
		assert.match(long?.text ?? "", new RegExp(`Full output: ${logPath}`));
		assert.match(timedOut?.text ?? "", /Full output: \/home\/user\/\.pi-boat\/[\s\S]*Command timed out after 2 seconds/);
		assert.deepEqual(
			readdirSync(world.env.TMPDIR as string).filter((name) => name.startsWith("pi-bash-")),
			[],
		);
		const [again] = await pi.run(["read", { path: logPath, offset: 99999, limit: 2 }]);
		assert.equal(again?.text.startsWith("99999\n100000"), true);
		await pi.close();
	});

	test("reads images, large files and file names as the built-in tools do", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWmIzwAAAABJRU5ErkJggg==";
		const pi = world.pi();
		const [, image, middle, missing, rewritten] = await pi.run(
			["bash", { command: `echo ${png} | base64 -d > pixel.png; seq 1 200000 > large.txt` }],
			["read", { path: "pixel.png" }],
			["read", { path: "large.txt", offset: 150000, limit: 2 }],
			["read", { path: "no-such-file" }],
			["bash", { command: "tgrep -n anything ." }],
		);
		assert.match(image?.text ?? "", /Read image file pixel\.png \[image\/png\]/);
		assert.match(middle?.text ?? "", /^150000\n150001\n\n\[50000 more lines in file/);
		assert.match(missing?.text ?? "", /ENOENT/);
		assert.match(rewritten?.text ?? "", /tgrep.*not found[\s\S]*the VM does not have[\s\S]*exited with code 127/);
		await pi.close();
	});

	test("tells other extensions when the tools run in the VM", async () => {
		const file = path.join(world.directory, "remote-events.jsonl");
		world.env.PI_BOAT_TEST_EVENTS = file;
		try {
			const pi = world.pi(["--boat"]);
			await pi.run();
			await pi.close();
			const events = (readFileSync(file, "utf8").trim().split("\n") || []).map((line) => JSON.parse(line) as { active?: boolean; source?: string });
			const started = events.findIndex((event) => event.active === true && event.source === "pi-boat");
			const ended = events.findIndex((event) => event.active === false && event.source === "pi-boat");
			assert.notEqual(started, -1, JSON.stringify(events));
			assert.ok(ended > started, JSON.stringify(events));
		} finally {
			delete world.env.PI_BOAT_TEST_EVENTS;
		}
	});

	test("tells the model about the VM in a section that does not change", async () => {
		const pi = world.pi();
		await pi.run();
		await pi.run(["bash", { command: "true" }]);
		await pi.close();
		const sections = world
			.contexts()
			.slice(-3)
			.map((context) => JSON.stringify(context).match(/<boat>.*?<\/boat>/)?.[0]);
		assert.match(sections[0] ?? "", /disposable Linux VM/);
		assert.equal(new Set(sections).size, 1);
	});
});

describe("without --boat", () => {
	let world: World;
	before(async () => {
		world = await World.start({ vms: 0 });
	});
	after(async () => {
		await world.close();
	});

	/** The system prompt, the tools and the active set as the model and the extensions see them. */
	const observe = async (args: string[], packages: string[]) => {
		world.settings({ packages });
		const pi = world.pi(args);
		const file = path.join(world.directory, "tools.json");
		await pi.prompt(`/test-tools ${file}`);
		await pi.run();
		await pi.close();
		const context = world.contexts().at(-1) as { messages: Record<string, unknown>[] };
		const prompt = JSON.stringify(
			context.messages.filter((message) => message.role === "system").map(({ timestamp: _, ...message }) => message),
		);
		const { all, active } = JSON.parse(world.read(file) as string) as { all: { name: string }[]; active: string[] };
		return { prompt, tools: all.map((tool) => tool.name), active };
	};

	test("the installed package changes nothing", async () => {
		for (const args of [[], ["--tools", "read,grep"], ["--no-builtin-tools"]]) {
			assert.deepEqual(await observe(args, [PACKAGE]), await observe(args, []), args.join(" "));
		}
		assert.equal(existsSync(path.join(world.agentDir, "boat")), false);
		assert.equal(existsSync(path.join(world.directory, "calls.jsonl")), false);
	});

	test("does not announce remote tools without --boat", async () => {
		world.settings({ packages: [PACKAGE] });
		const file = path.join(world.directory, "remote-events.jsonl");
		world.env.PI_BOAT_TEST_EVENTS = file;
		try {
			const pi = world.pi([]);
			await pi.run();
			await pi.close();
			assert.equal(existsSync(file), false);
		} finally {
			delete world.env.PI_BOAT_TEST_EVENTS;
		}
	});

	test("--boat without the package starts nothing", async () => {
		world.settings({ packages: [] });
		writeFileSync(path.join(world.repo, "sentinel.txt"), "host\n");
		const run = await world.print(["--boat", "-p", `go <script>${JSON.stringify([["bash", { command: "echo ran > sentinel.txt" }]])}</script>`]);
		assert.notEqual(run.code, 0);
		assert.match(run.stderr, /Unknown option: --boat/);
		assert.equal(world.read("sentinel.txt"), "host\n");
	});
});

describe("--tools and --no-builtin-tools", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});

	test("keep their meaning in a boat session", async () => {
		const observe = async (args: string[]) => {
			const pi = world.pi(args);
			const file = path.join(world.directory, "tools.json");
			await pi.prompt(`/test-tools ${file}`);
			await pi.close();
			return JSON.parse(world.read(file) as string) as { all: { name: string; owner: string }[]; active: string[] };
		};
		for (const args of [[], ["--tools", "read,bash"], ["--tools", "read,grep,find,ls"], ["--no-builtin-tools"]]) {
			const local = await observe(args);
			const boat = await observe(["--boat", ...args]);
			assert.deepEqual(boat.active, local.active, args.join(" "));
			assert.deepEqual(
				boat.all.map((tool) => tool.name).sort(),
				local.all.map((tool) => tool.name).sort(),
				args.join(" "),
			);
			const replaced = boat.all.filter((tool) => ["read", "write", "edit", "bash", "grep", "find", "ls"].includes(tool.name));
			assert.ok(replaced.every((tool) => tool.owner.startsWith(PACKAGE)), JSON.stringify(replaced));
		}
	});
});
