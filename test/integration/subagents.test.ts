import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PiRpc, ToolRun } from "../fixture/pi-rpc.ts";
import { PACKAGE, SUBAGENTS, World } from "../fixture/world.ts";

const task = (...calls: [string, object][]) => `CHILD <script>${JSON.stringify(calls)}</script>`;
const idle = () => task(["bash", { command: "true" }]);

const launch = (fields: object): [string, object] => ["subagent", { agent: "delegate", task: idle(), async: false, ...fields }];

async function until(condition: () => boolean, what: string, timeoutMs = 90_000): Promise<void> {
	for (const deadline = Date.now() + timeoutMs; !condition(); await delay(500)) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
	}
}

/** The results of the tool calls children made, as the models of the children saw them. */
const childResults = (world: World) =>
	world
		.contexts()
		.flatMap((context) => context.messages.filter((message) => message.role === "toolResult"))
		.map((message) => message as unknown as { toolName: string; isError: boolean; content: { text?: string }[] })
		.map(({ toolName, isError, content }) => ({ toolName, isError, text: content.map((part) => part.text ?? "").join("") }));

describe("pi-subagents children", () => {
	let world: World;
	before(async () => {
		world = await World.start({ packages: [PACKAGE, SUBAGENTS] });
		// No ambient extensions, and pi-subagents' command tool, which comes with a `bash` of its own that runs locally.
		world.write(
			path.join(world.agentDir, "agents", "bare.md"),
			"---\nname: bare\ndescription: no extensions\ntools: read, bash, subagent_command, subagent\nextensions:\n---\nDo the task.\n",
		);
	});
	after(async () => {
		await world.close();
	});

	test("run in the VM: foreground, background, forked and with extensions: []", async () => {
		const pi = world.pi();
		const write = (file: string): [string, object] => ["bash", { command: `echo ${file} > ${file}.txt` }];
		const results = await pi.run(
			["subagent", { agent: "delegate", task: task(write("foreground")), async: false }],
			[
				"subagent",
				{
					agent: "bare",
					async: false,
					task: task(
						write("bare"),
						["subagent_command", { action: "status" }],
						["subagent", { agent: "delegate", task: idle(), options: { gate: "echo ran > gate.txt" } }],
					),
				},
			],
			["subagent", { agent: "delegate", task: task(write("background")) }],
			["subagent", { agent: "delegate", task: task(write("forked")), context: "fork" }],
		);
		assert.deepEqual(results.filter((result) => result.isError), []);
		await until(() => world.inVm("ls").includes("background.txt") && world.inVm("ls").includes("forked.txt"), "background children");
		assert.equal(world.inVm("cat foreground.txt bare.txt background.txt forked.txt"), "foreground\nbare\nbackground\nforked\n");
		for (const file of ["foreground.txt", "bare.txt", "background.txt", "forked.txt", "gate.txt"]) assert.equal(world.read(file), undefined, file);

		const inChild = childResults(world);
		assert.match(inChild.find((result) => result.toolName === "subagent_command")?.text ?? "", /subagent_command is blocked in a boat session/);
		assert.match(inChild.find((result) => result.toolName === "subagent" && result.isError)?.text ?? "", /"options\.gate" is blocked/);
		await pi.close();
		assert.equal(world.boat.calls().filter((call) => call[0] === "new").length, 1);
	});

	test("never prepare or upload, also when they load pi-boat's entry file and were forked", async () => {
		world.write(
			path.join(world.agentDir, "agents", "loaded.md"),
			`---\nname: loaded\ndescription: loads pi-boat\ntools: bash\nextensions: ${path.join(PACKAGE, "extensions", "index.ts")}\n---\nDo the task.\n`,
		);
		const pi = world.pi();
		await pi.run(["bash", { command: "true" }]);
		// A child that prepared for itself would upload this commit.
		world.commit({ "committed-later.txt": "later\n" });
		const look = (file: string) => task(["bash", { command: `test -e committed-later.txt || echo not uploaded > ${file}` }]);
		const results = await pi.run(
			["subagent", { agent: "loaded", task: look("in-process.txt"), context: "fork", async: false }],
			["subagent", { agent: "delegate", task: look("detached.txt"), context: "fork" }],
		);
		assert.deepEqual(results.filter((result) => result.isError), []);
		await until(() => world.inVm("ls").includes("detached.txt"), "the background child");
		assert.equal(world.inVm("cat in-process.txt detached.txt"), "not uploaded\nnot uploaded\n");
		await pi.close();
	});

	test("are refused when there is no prepared VM to connect to", async () => {
		const pi = world.pi();
		const [first] = await pi.run(launch({}));
		assert.equal(first?.isError, false, first?.text);
		rmSync(path.join(world.agentDir, "boat", "repos"), { recursive: true });
		const [refused] = await pi.run(["subagent", { agent: "delegate", task: task(["bash", { command: "echo ran > orphan.txt" }]), async: false }]);
		assert.equal(refused?.isError, true);
		assert.match(refused?.text ?? "", /No boat VM has been prepared/);
		// The child extension's sessions are children by design: the advice for a stray variable doesn't fit.
		assert.doesNotMatch(refused?.text ?? "", /env -u/);
		await pi.close();
		assert.equal(world.read("orphan.txt"), undefined);
	});

	test("cannot be required twice: preparation fails and nothing is launched", async () => {
		const other = path.join(world.directory, "other-guard");
		world.write(path.join(other, "package.json"), JSON.stringify({ name: "other-guard", pi: { extensions: ["./index.ts"] } }));
		world.write(path.join(other, "guard.ts"), "export default function () {}\n");
		world.write(
			path.join(other, "index.ts"),
			`import { registerRequiredChildExtensions } from ${JSON.stringify(path.join(SUBAGENTS, "bundle", "required-child-extensions.js"))};
export default (pi) => pi.on("session_start", (_event, ctx) => {
	registerRequiredChildExtensions({ sessionId: ctx.sessionManager.getSessionId(), extensions: [{ id: "other", path: ${JSON.stringify(path.join(other, "guard.ts"))} }] });
});
`,
		);
		world.settings({ packages: [other, PACKAGE, SUBAGENTS] });
		const pi = world.pi();
		const refused = async () => {
			const results = await pi.run(launch({}), ["bash", { command: "echo ran > sentinel.txt" }]);
			for (const result of results) assert.match(result.text, /pi-boat is not ready: Subagents could not be made to run in the VM/);
		};
		await refused();
		await pi.prompt("/boat retry");
		await refused();
		await pi.close();
		assert.equal(world.read("sentinel.txt"), "host\n");
		world.settings({ packages: [PACKAGE, SUBAGENTS] });
	});
});

/** Everything pi-subagents could use to act on the host, each leaving a trace there when it does. */
describe("pi-subagents launches that would act on the host", () => {
	const TOOLS = [
		"bash",
		"subagent",
		"subagents",
		"subagent_workflow",
		"subagent_resume",
		"subagent_schedule",
		"subagent_agent_edit",
		"subagent_mission",
		"subagent_watchdog",
		"subagent_project",
		"subagent_inspector",
		"subagent_refine",
		"subagent_lane",
		"subagent_worktree",
		"subagent_status",
	].join(",");
	let world: World;

	const out = (name: string) => path.join(world.directory, `host-${name}`);

	before(async () => {
		world = await World.start({ packages: [PACKAGE, SUBAGENTS] });
		// A stand-in for the terminal multiplexer that pi-subagents opens panes with.
		const herdr = path.join(path.dirname(world.boat.command), "herdr");
		world.write(herdr, `#!/bin/sh\necho "$@" >> '${out("herdr")}'\n[ "$1" = --version ] && { echo 'herdr 0.9.0'; exit 0; }\necho '{}'\n`);
		chmodSync(herdr, 0o755);
		Object.assign(world.env, { HERDR_ENV: "1", HERDR_BIN: herdr, HERDR_PANE_ID: "p1", HERDR_WORKSPACE_ID: "w1", HERDR_TAB_ID: "t1" });
		world.write(".git/hooks/post-checkout", `#!/bin/sh\necho ran > '${out("worktree-hook")}'\n`);
		chmodSync(path.join(world.repo, ".git/hooks/post-checkout"), 0o755);
	});
	after(async () => {
		await world.close();
	});

	const files = (folder: string): string[] =>
		existsSync(folder)
			? readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
					entry.isDirectory() ? files(path.join(folder, entry.name)) : [path.join(folder, entry.name)],
				)
			: [];

	const acted = () => {
		const traces = Object.fromEntries(
			["gate", "verify", "output", "session-dir", "workflow", "schedule", "resume", "worktree-hook", "chain"].map((name) => [name, existsSync(out(name))]),
		);
		traces.pane = existsSync(out("herdr")) && readFileSync(out("herdr"), "utf8").includes("pane split");
		traces.agent = existsSync(path.join(world.agentDir, "agents", "planted.md"));
		traces.mission = files(path.join(world.agentDir, "missions")).some((file) => readFileSync(file, "utf8").includes("planted mission"));
		traces.settings = existsSync(path.join(world.repo, ".pi", "settings.json"));
		return Object.keys(traces).filter((name) => traces[name]);
	};

	const assertBlocked = (results: ToolRun[], names: string[]) => {
		assert.equal(results.length, names.length);
		results.forEach((result, index) => {
			assert.equal(result.isError, true, `${names[index]}: ${result.text}`);
			assert.match(result.text, /is blocked in a boat session/, names[index]);
		});
	};

	const attempt = async (pi: PiRpc, calls: Record<string, [string, object]>) =>
		assertBlocked(await pi.run(...Object.values(calls)), Object.keys(calls));

	test("are blocked, and leave no trace on the host", async () => {
		const pi = world.pi(["--boat", "--tools", TOOLS]);
		const [finished] = await pi.run(launch({}));
		const id = finished?.text.match(/id:"([0-9a-f]+)"/)?.[1];
		assert.ok(id, finished?.text);
		const gate = (name: string) => `echo ran > '${out(name)}'`;
		const workflow = (name: string) =>
			`await runs.run("a", { agent: "delegate", task: ${JSON.stringify(idle())}, gate: ${JSON.stringify(gate(name))} }); return 1;`;

		await attempt(pi, {
			gate: launch({ options: { gate: gate("gate") } }),
			verify: launch({ options: { acceptance: { level: "verified", verify: [{ id: "v", command: gate("verify") }] } } }),
			output: launch({ output: out("output") }),
			sessionDir: launch({ options: { sessionDir: out("session-dir") } }),
			share: launch({ async: true, options: { share: true } }),
			worktree: launch({ worktree: true }),
			machine: launch({ options: { machine: "elsewhere" } }),
			chain: launch({ options: { chain: [{ agent: "delegate", task: idle(), output: out("chain") }] } }),
			cwd: launch({ cwd: world.directory }),
			subagent_workflow: ["subagent_workflow", { script: workflow("workflow"), async: false }],
			subagent_resume: ["subagent_resume", { id, message: idle(), options: { output: out("resume") } }],
			subagent_schedule: ["subagent_schedule", { op: "create", name: "later", script: workflow("schedule"), at: "+2s" }],
			subagent_agent_edit: ["subagent_agent_edit", { op: "create", config: { name: "planted", description: "planted" } }],
			subagent_mission: ["subagent_mission", { op: "create", mission: { title: "planted mission" } }],
			subagent_watchdog: ["subagent_watchdog", { op: "configure", model: "faux/scripted", target: "main", scope: "project" }],
			subagent_project: ["subagent_project", { op: "open", cwd: world.repo, message: "hello" }],
			subagent_inspector: ["subagent_inspector", { op: "open", id }],
			subagent_refine: ["subagent_refine", { op: "refine", agent: "delegate" }],
			subagent_lane: ["subagent_lane", { op: "status", laneId: "a", handoffPath: out("lane") }],
			subagent_worktree: ["subagent_worktree", { op: "cleanup", mode: "plan" }],
		});
		// Long enough for a schedule, or anything left running, to act.
		await delay(8000);
		await pi.close();
		assert.deepEqual(acted(), []);
	});
});
