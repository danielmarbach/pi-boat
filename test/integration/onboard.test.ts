import assert from "node:assert/strict";
import { existsSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { type PiRpc } from "../fixture/pi-rpc.ts";
import { World } from "../fixture/world.ts";

const script = (...calls: [string, object][]) => `<script>${JSON.stringify(calls)}</script>`;
const notifications = (pi: PiRpc) => pi.ui.filter((request) => request.method === "notify").map((request) => String(request.message));
const SETUP = "#!/usr/bin/env bash\nset -euo pipefail\necho ran >> ~/setup-runs";
const propose = (more: object = {}): [string, object] => ["propose_setup", { setupScript: SETUP, report: "Installs nothing.", ...more }];

describe("/boat init before there is a VM", () => {
	let world: World;
	before(async () => {
		world = await World.start({ vms: 0, signing: true, files: { ".pi/keep": "" } });
	});
	after(async () => {
		await world.close();
	});
	beforeEach(() => {
		world.git("reset", "-q", "--hard");
		world.git("clean", "-qfd");
	});

	test("proposes from reading, writes and commits what the user agreed to, and says what is next", async () => {
		world.write("unrelated.txt", "mine\n");
		world.git("add", "unrelated.txt");
		const pi = world.pi([]);
		pi.selections.push("Show the files", "Write them", "Commit them");
		const shown: string[] = [];
		pi.onDialog = (request) => {
			if (request.method === "editor") shown.push(JSON.stringify(request));
		};
		await pi.prompt(`/boat init it needs a broker ${script(["read", { path: "sentinel.txt" }], propose({ compose: "services: {}" }))}`);
		const said = notifications(pi).join("\n");
		assert.match(said, /nothing was run yet:\n\nInstalls nothing\./);
		assert.match(said, /The setup is committed\. Next:\n {2}1\. Quit pi and start it again with: pi --boat/);
		assert.match(shown[0] ?? "", /setup-runs.*services: \{\}.*setup\.sh/);
		assert.equal(world.read(".boat/setup.sh"), `${SETUP}\n`);
		assert.equal(world.read(".boat/compose.yaml"), "services: {}\n");
		assert.deepEqual(JSON.parse(world.read(".pi/boat.json") ?? ""), { setup: ".boat/setup.sh" });
		assert.equal(world.git("show", "--format=", "--name-only", "HEAD").trim(), ".boat/compose.yaml\n.boat/setup.sh\n.pi/boat.json");
		assert.equal(world.git("diff", "--cached", "--name-only").trim(), "unrelated.txt");
		assert.deepEqual(world.boat.calls().filter(([command]) => command !== "list"), []);
		const request = JSON.stringify(world.contexts().at(-1));
		assert.match(request, /only from reading the repository.*What I know about this repository.*it needs a broker/);
		await pi.close();
		world.git("reset", "-q", "--hard", "HEAD~1");
	});

	test("the helper can't run anything, and reads only what is committed", async () => {
		const outside = path.join(world.directory, "sentinel");
		symlinkSync("../sentinel", path.join(world.repo, "@link"));
		symlinkSync("..", path.join(world.repo, "it’s"));
		world.git("add", "@link", "it’s");
		world.commit({ "real folder/file.txt": "committed\n", ".gitignore": ".env\n" });
		world.write(".env", "TOKEN=abc\n");
		world.write("sentinel.txt", "not committed\n");
		const blocked: [string, object][] = [
			["read", { path: outside }],
			["read", { path: "../sentinel" }],
			["read", { path: "~/.ssh/config" }],
			["read", { path: "@link" }],
			["read", { path: "it's/sentinel" }],
			["ls", { path: "it’s" }],
			["read", { path: "real\u00a0folder/file.txt" }],
			["read", { path: ".env" }],
			["read", { path: ".git/config" }],
			["read", { path: path.join(world.repo, "sentinel.txt") }],
			["grep", { pattern: "host", path: ".." }],
			["find", { pattern: "*", path: "/" }],
		];
		const pi = world.pi([]);
		await pi.prompt(
			`/boat init ${script(
				["bash", { command: `touch ${path.join(world.directory, "ran")}` }],
				["write", { path: "written", content: "x" }],
				...blocked,
				["read", { path: "real folder/file.txt" }],
				["read", { path: "sentinel.txt" }],
				["ls", {}],
				propose(),
			)}`,
		);
		const results = (world.contexts().at(-1)?.messages ?? []).filter((message) => message.role === "toolResult").map((message) => JSON.stringify(message));
		assert.equal(results.length, blocked.length + 6);
		for (const result of results.slice(0, 2)) assert.match(result, /not found|can be used here/);
		for (const result of results.slice(2, 2 + blocked.length)) assert.match(result, /Only existing files of the repository can be read here/);
		assert.match(results.at(-4) ?? "", /committed/);
		assert.match(results.at(-3) ?? "", /host/);
		assert.doesNotMatch(results.at(-3) ?? "", /not committed/);
		assert.match(results.at(-2) ?? "", /real folder/);
		assert.doesNotMatch(results.at(-2) ?? "", /\.env|\.git\W|@link|it’s/);
		assert.equal(existsSync(path.join(world.directory, "ran")), false);
		assert.equal(world.read("written"), undefined);
		assert.match(notifications(pi).at(-1) ?? "", /Nothing was written/);
		assert.equal(world.read(".boat/setup.sh"), undefined);
		assert.deepEqual(readdirSync(path.join(world.directory, "tmp")).filter((name) => name.startsWith("pi-boat-init")), []);
		await pi.close();
	});

	test("refuses a proposal that hides something, and writes nothing without one", async () => {
		const pi = world.pi([]);
		await pi.prompt(`/boat init ${script(propose({ setupScript: `${SETUP}\necho ‮abc` }))}`);
		assert.match(notifications(pi).at(-1) ?? "", /pi-boat: the agent ended without a proposal/);
		assert.equal(world.read(".boat/setup.sh"), undefined);
		await pi.close();
	});

	test("keeps an existing setup unless asked, and the other settings always", async () => {
		world.commit({ ".pi/boat.json": JSON.stringify({ machine: "large", setup: "old.sh" }) });
		const pi = world.pi([]);
		pi.selections.push("Keep it");
		await pi.prompt(`/boat init ${script(propose())}`);
		assert.equal(world.read(".boat/setup.sh"), undefined);
		pi.selections.push("Propose a new one", "Write them", "Not now");
		await pi.prompt(`/boat init ${script(propose())}`);
		assert.deepEqual(JSON.parse(world.read(".pi/boat.json") ?? ""), { machine: "large", setup: ".boat/setup.sh" });
		assert.match(notifications(pi).at(-1) ?? "", /Next:\n {2}1\. Commit \.boat\/setup\.sh, \.pi\/boat\.json\n {2}2\. Quit pi/);
		await pi.close();
		world.git("reset", "-q", "--hard", "HEAD~1");
	});

	test("doesn't write through a symbolic link", async () => {
		symlinkSync(world.directory, path.join(world.repo, ".boat"));
		const pi = world.pi([]);
		pi.selections.push("Write them");
		await pi.prompt(`/boat init ${script(propose())}`);
		assert.match(notifications(pi).at(-1) ?? "", /\.boat is a symbolic link/);
		assert.equal(existsSync(path.join(world.directory, "setup.sh")), false);
		await pi.close();
	});

	test("says how to install and sign in, and what /boat is for", async () => {
		world.boat.update((state) => {
			state.unauthorized = true;
		});
		const pi = world.pi([]);
		pi.selections.push("Write them", "Not now");
		await pi.prompt(`/boat init ${script(propose())}`);
		assert.match(notifications(pi)[0] ?? "", /while the agent reads.*\n {2}Sign in to boat: boat login/);
		assert.match(notifications(pi).at(-1) ?? "", /2\. Sign in to boat: boat login\n {2}3\. Quit pi/);
		await pi.prompt("/boat status");
		assert.match(notifications(pi).at(-1) ?? "", /runs on your machine\. Start pi --boat.*\/boat init/);
		await pi.close();
		const printed = await world.print(["-p", "/boat init"]);
		assert.match(printed.stderr, /needs pi's UI/);
		assert.equal(printed.code, 1);
	});
});

describe("a setup script that fails at the first start", () => {
	let world: World;
	const BROKEN = "echo one >> ~/runs\necho 'no such thing: frob' >&2\nexit 7\n";
	before(async () => {
		world = await World.start({ config: { setup: ".boat/setup.sh" }, files: { ".boat/setup.sh": BROKEN } });
	});
	after(async () => {
		await world.close();
	});

	test("keeps the tools blocked, or lets the agent repair it in the VM and runs again until it works", async () => {
		const blocked = world.pi(["--boat", "--boat-yes"]);
		blocked.selections.push("Keep the tools blocked");
		const [refused] = await blocked.run(["bash", { command: "echo no" }]);
		assert.match(refused?.text ?? "", /failed with exit code 7:\nno such thing: frob/);
		await blocked.close();

		const pi = world.pi(["--boat", "--boat-yes"]);
		pi.selections.push("Repair it");
		await pi.waitFor((event) => event.type === "agent_settled");
		const request = JSON.stringify(world.contexts().at(-1)?.messages);
		assert.match(request, /setup script of this repository failed.*fix `\.boat\/setup\.sh`.*no such thing: frob/);
		const [works] = await pi.run(["bash", { command: "echo 'echo two >> ~/runs' > .boat/setup.sh; git commit -qam fix; cat ~/runs" }]);
		assert.equal(works?.text, "one\none\n");
		pi.selections.push("Deliver", "Deliver unsigned");
		await pi.prompt("/boat deliver");
		assert.equal(world.read(".boat/setup.sh"), "echo two >> ~/runs\n");
		await pi.close();

		const next = world.pi(["--boat", "--boat-yes"]);
		assert.equal((await next.run(["bash", { command: "cat ~/runs" }]))[0]?.text, "one\none\ntwo\n");
		await next.close();
	});
});
