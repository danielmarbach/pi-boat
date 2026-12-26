import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PiRpc } from "../fixture/pi-rpc.ts";
import { type Vm, World } from "../fixture/world.ts";

const script = (...calls: [string, object][]) => `go <script>${JSON.stringify(calls)}</script>`;

const run = async (pi: PiRpc, command: string) => {
	const [result] = await pi.run(["bash", { command }]);
	return result as { text: string; isError: boolean };
};

const boatCalls = (world: World, verb: string) =>
	existsSync(path.join(world.directory, "calls.jsonl")) ? world.boat.calls().filter((call) => call[0] === verb) : [];

/** The approval dialogs of the upload. */
const confirmations = (pi: PiRpc) => pi.ui.filter((request) => String(request.title).startsWith("Upload ")).map((request) => String(request.title));

const notifications = (pi: PiRpc) => pi.ui.filter((request) => request.method === "notify").map((request) => String(request.message));

const userConfig = (world: World, config: object) => world.write(path.join(world.agentDir, "boat.json"), JSON.stringify(config));

/** Stop the VM as boat does: the disk stays, the machine is gone. */
function stopVm(world: World, vm: Vm = world.vm): void {
	vm.container.stop();
	world.boat.update((state) => {
		(state.sandboxes[vm.id] as { state: string }).state = "stopped";
	});
}

describe("approval", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});

	test("without a UI, --boat-yes is required and nothing happens without it", async () => {
		const prompt = script(["bash", { command: "echo ran > sentinel.txt" }]);
		const refused = await world.print(["--boat", "-p", prompt]);
		assert.match(refused.stderr, /needs your approval.*--boat-yes/s);
		assert.equal(boatCalls(world, "new").length, 0);
		assert.equal(world.read("sentinel.txt"), "host\n");

		const approved = await world.print(["--boat", "--boat-yes", "-p", prompt]);
		assert.equal(approved.code, 0, approved.stderr);
		assert.equal(world.inVm("cat sentinel.txt"), "ran\n");
		assert.equal(world.read("sentinel.txt"), "host\n");
		assert.equal(boatCalls(world, "new").length, 1);
	});

	test("without a UI, preparation is written to stderr, each step once, and nothing to stdout", async () => {
		const prompt = script(["bash", { command: "true" }]);
		const steps = /^boat: preparing\nboat: connecting to bx_test0001\nboat: uploading the code\nboat: bx_test0001\n$/;
		const result = await world.print(["--boat", "--boat-yes", "-p", prompt]);
		assert.equal(result.stdout, "done\n");
		assert.match(result.stderr.split("\n").filter((line) => line.startsWith("boat: ")).join("\n") + "\n", steps);

		const state = (value: string) =>
			world.boat.update((boat) => {
				(boat.sandboxes["bx_test0001"] as { state: string }).state = value;
			});
		state("starting");
		const polls = () => boatCalls(world, "info").length;
		const before = polls();
		const waiting = world.print(["--boat", "--boat-yes", "-p", prompt]);
		while (polls() < before + 3) await delay(100);
		state("ready");
		const lines = (await waiting).stderr.split("\n").filter((line) => line.startsWith("boat: waiting"));
		assert.deepEqual(lines, ["boat: waiting for bx_test0001 (starting)"]);

		// A pi that only connects stays silent.
		world.env.PI_SUBAGENT_CHILD = "1";
		const child = await world.print(["--boat", "-p", prompt]);
		delete world.env.PI_SUBAGENT_CHILD;
		assert.equal(child.code, 0, child.stderr);
		assert.doesNotMatch(child.stderr, /boat: /);

		const rpc = world.pi();
		await run(rpc, "true");
		assert.doesNotMatch(rpc.stderr, /boat: /);
		await rpc.close();
	});

	test("a prompt after --boat is submitted, not lost, also when pi -p would end at once", async () => {
		const prompt = script(["bash", { command: "echo swallowed >> sentinel.txt" }]);
		const result = await world.print(["--boat-yes", "-p", "--boat", prompt]);
		assert.equal(result.code, 0, result.stderr);
		assert.match(result.stderr, /as the value of --boat; it is sent as your prompt\. Put --boat last\./);
		assert.equal(result.stdout, "done\n");
		assert.match(world.inVm("cat sentinel.txt"), /swallowed/);
		assert.equal(world.read("sentinel.txt"), "host\n");
	});

	test("refused: no VM, nothing runs; /boat retry asks again", async () => {
		userConfig(world, { exclude: ["asks_again"] });
		const before = world.boat.calls().length;
		const pi = world.pi();
		pi.confirm = false;
		const result = await run(pi, "echo ran > sentinel.txt");
		// Enter takes the first option.
		assert.deepEqual(pi.ui.find((request) => request.method === "select")?.options, ["Cancel", "Upload"]);
		assert.equal(result.isError, true);
		assert.match(result.text, /Not approved: no VM was created and nothing was uploaded/);
		assert.equal(world.boat.calls().length, before);
		assert.equal(world.read("sentinel.txt"), "host\n");
		pi.confirm = true;
		await pi.prompt("/boat retry");
		assert.equal(confirmations(pi).length, 2);
		assert.equal((await run(pi, "echo ok")).text, "ok\n");
		await pi.prompt("/boat");
		assert.match(notifications(pi).at(-1) ?? "", /VM bx_test0001: ready\nSSH 127\.0\.0\.1:\d+\nBranch main/);
		await pi.close();
	});

	test("asks once, again after a change, and says what is not uploaded", async () => {
		world.write("uncommitted.txt", "only on the host\n");
		let pi = world.pi();
		const result = await run(pi, "test -e uncommitted.txt || echo not here");
		assert.equal(result.text, "not here\n");
		assert.deepEqual(confirmations(pi), []);
		assert.ok(notifications(pi).includes("pi-boat: Uncommitted changes are not uploaded."));
		await pi.close();

		userConfig(world, { exclude: ["changed"] });
		pi = world.pi();
		await run(pi, "true");
		assert.equal(confirmations(pi).length, 1);
		assert.match(confirmations(pi)[0] as string, /Blocked tools: .*changed\nUncommitted changes are not uploaded\./s);
		await pi.close();
	});
});

describe("the approval dialog", () => {
	let world: World;
	const data = () => path.join(world.agentDir, "skills", "picked", "data.txt");
	before(async () => {
		world = await World.start({
			config: { skills: ["picked"], setup: "setup.sh" },
			files: { "setup.sh": "true\n" },
		});
		world.write(path.join(path.dirname(data()), "SKILL.md"), "---\nname: picked\ndescription: picked\n---\n");
		world.write(data(), "first\n");
	});
	after(async () => {
		await world.close();
	});

	/** The dialog of a new pi; none when nothing is asked. */
	const asked = async (confirm = true) => {
		const pi = world.pi();
		pi.confirm = confirm;
		await run(pi, "true");
		await pi.close();
		return confirmations(pi)[0];
	};

	test("says whether a VM exists, why it asks and what changed", async () => {
		assert.match((await asked(false)) ?? "", /VM: none yet\nWhy it asks: nothing is approved for this repository yet\n/);

		const yes = world.pi(["--boat", "--boat-yes"]);
		await run(yes, "true");
		await yes.close();
		assert.match(
			(await asked()) ?? "",
			/VM: bx_test0001 is recorded and is used again if boat still has it\nWhy it asks: first interactive approval, although a VM exists \(an earlier start with --boat-yes\)\n/,
		);
		assert.equal(await asked(), undefined);

		userConfig(world, { machine: "small" });
		assert.match((await asked()) ?? "", /Why it asks: changed since your last approval: machine\n/);
		world.commit({ "setup.sh": "echo more\n" });
		world.write(data(), "second\n");
		assert.match((await asked()) ?? "", /Why it asks: changed since your last approval: the setup script, skill picked\n/);
	});

	test("keeps an approval stored as the hash alone, and then lists no changes", async () => {
		const file = path.join(world.agentDir, "boat", "approvals.json");
		const approvals = JSON.parse(world.read(file) as string) as Record<string, { hash: string }>;
		world.write(file, JSON.stringify({ [world.repo]: approvals[world.repo]?.hash }));
		assert.equal(await asked(), undefined);
		userConfig(world, { machine: "large" });
		assert.match((await asked()) ?? "", /is used again if boat still has it\nWhy it asks: something changed since your last approval\nRepository/);
	});
});

describe("what a project asks for", () => {
	let world: World;
	const skillFile = () => path.join(world.agentDir, "skills", "picked", "data.txt");
	before(async () => {
		world = await World.start({
			config: { skills: ["picked"], machine: "xlarge", leaseMinutes: 43200, maxRoundTripMs: 5000 },
		});
		world.write(path.join(path.dirname(skillFile()), "SKILL.md"), "---\nname: picked\ndescription: picked\n---\n");
		world.write(skillFile(), "first\n");
	});
	after(async () => {
		await world.close();
	});

	const uploaded = () => world.inVm(`cat "${skillFile()}" 2>/dev/null || echo not uploaded`);
	const created = () => boatCalls(world, "new").at(-1)?.join(" ") ?? "";
	const lastExtend = () => boatCalls(world, "extend").at(-1)?.join(" ") ?? "";

	test("--boat-yes ignores it and says so, until it was approved; a changed skill file asks again", async () => {
		const ignored = await world.print(["--boat-yes", "-p", script(["bash", { command: "true" }])]);
		assert.equal(ignored.code, 0, ignored.stderr);
		assert.match(ignored.stderr, /its skills, machine, leaseMinutes, maxRoundTripMs are ignored/);
		assert.match(created(), /--type default --ttl 7200 /);
		assert.equal(uploaded(), "not uploaded\n");

		let pi = world.pi(["--boat"]);
		await run(pi, "true");
		assert.match(
			confirmations(pi)[0] ?? "",
			/Machine: xlarge\nLease: 43200 minutes\nRound trip limit: 5000 ms.*\nUploaded skills:\n {2}picked \(.*\): 2 files, \d+B/s,
		);
		assert.equal(uploaded(), "first\n");
		await pi.close();

		pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "true");
		assert.ok(!notifications(pi).some((text) => text.includes("ignored")));
		assert.match(lastExtend(), /--ttl 2592000 /);
		await pi.close();

		world.write(skillFile(), "second\n");
		pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "true");
		assert.ok(notifications(pi).some((text) => text.includes("are ignored")));
		assert.equal(uploaded(), "first\n");
		await pi.close();

		pi = world.pi(["--boat"]);
		await run(pi, "true");
		assert.equal(confirmations(pi).length, 1);
		assert.equal(uploaded(), "second\n");
		await pi.close();
	});
});

describe("/boat status", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});

	test("does not resume a stopped VM", async () => {
		const pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "true");
		stopVm(world);
		await pi.prompt("/boat status");
		assert.match(notifications(pi).at(-1) ?? "", /VM bx_test0001: boat reports it as stopped\n[\s\S]*does not report the VM as running, so its commits were not collected/);
		assert.deepEqual(boatCalls(world, "resume"), []);
		await pi.close();
		assert.deepEqual(boatCalls(world, "resume"), []);
	});
});

describe("between two sessions", () => {
	let world: World;
	before(async () => {
		world = await World.start({
			config: { setup: ".boat/setup.sh" },
			files: { ".boat/setup.sh": "echo run >> ~/setup-runs\n", "packages/app/readme": "sub\n" },
		});
		world.git("tag", "v1");
		world.git("branch", "not-uploaded");
	});
	after(async () => {
		await world.close();
	});

	test("uploads the branch and its tags, runs setup once, resumes a stopped VM and fast-forwards it", async () => {
		let pi = world.pi(["--boat", "--approve"], path.join(world.repo, "packages/app"));
		assert.equal((await run(pi, "pwd; git log --format=%s | wc -l; git tag; git branch --format='%(refname:short)'; git remote")).text, `${world.repo}/packages/app\n1\nv1\nmain\n`);
		await pi.close();
		const first = world.record() as { endpoint: { port: number } };

		stopVm(world);
		world.boat.update((state) => {
			(state.sandboxes[world.vm.id] as { execFailuresAfterResume: number }).execFailuresAfterResume = 2;
		});
		world.commit({ "new.txt": "added later\n" });

		pi = world.pi(["--boat", "--approve"]);
		assert.equal((await run(pi, "cat new.txt ~/setup-runs; git status --porcelain")).text, "added later\nrun\n");
		assert.deepEqual(boatCalls(world, "resume"), [["resume", world.vm.id, "--no-env", "--json"]]);
		assert.equal(boatCalls(world, "new").length, 1);
		assert.notEqual((world.record() as typeof first).endpoint.port, first.endpoint.port);

		// Stopped while pi runs: a definite error, and /boat retry brings it back.
		stopVm(world);
		const lost = await run(pi, "true");
		assert.equal(lost.isError, true);
		assert.match(lost.text, /VM bx_test0001 is stopped/);
		await pi.prompt("/boat retry");
		assert.equal((await run(pi, "echo back")).text, "back\n");
		await pi.close();

		world.commit({ ".boat/setup.sh": "echo changed >> ~/setup-runs\n" });
		pi = world.pi(["--boat", "--approve", "--boat-yes"]);
		assert.equal((await run(pi, "cat ~/setup-runs")).text, "run\nchanged\n");
		await pi.close();
	});

	test("keeps commits made in the VM, and stops when the branch can't fast-forward", async () => {
		let pi = world.pi(["--boat", "--approve", "--boat-yes"]);
		assert.equal((await run(pi, "echo work > vm.txt && git add vm.txt && git commit -qm 'vm work' && echo ok")).text, "ok\n");
		await pi.close();

		// Only the VM moved: nothing to upload.
		pi = world.pi(["--boat", "--approve", "--boat-yes"]);
		assert.equal((await run(pi, "git log -1 --format=%s")).text, "vm work\n");
		await pi.close();

		world.commit({ "host.txt": "host work\n" });
		pi = world.pi(["--boat", "--approve", "--boat-yes"]);
		const refused = await run(pi, "git log -1 --format=%s");
		assert.equal(refused.isError, true);
		assert.match(refused.text, /The branch main in the VM can't be fast-forwarded to yours/);
		await pi.close();
		assert.equal(world.inVm("git log -1 --format=%s; test -e host.txt || echo not uploaded"), "vm work\nnot uploaded\n");

		world.git("switch", "-q", "not-uploaded");
		pi = world.pi(["--boat", "--approve", "--boat-yes"]);
		assert.match((await run(pi, "true")).text, /The VM holds the branch main/);
		await pi.close();
		world.git("switch", "-q", "main");
	});

	test("says which VM and which commits it leaves behind when boat no longer knows the VM", async () => {
		await world.addVm();
		world.boat.update((state) => {
			delete state.sandboxes.bx_test0001;
		});
		const pi = world.pi(["--boat", "--approve", "--boat-yes"]);
		await run(pi, "true");
		assert.match(
			notifications(pi).join("\n"),
			/does not know the VM bx_test0001.*another boat account.*not delivered stay in refs\/boat\/bx_test0001\/tip\./,
		);
		assert.match(world.git("log", "-1", "--format=%s", "refs/boat/bx_test0001/tip"), /vm work/);
		await pi.close();
	});
});

describe("a new VM that is far away", () => {
	let world: World;
	before(async () => {
		world = await World.start({ vms: 4 });
		userConfig(world, { maxRoundTripMs: 0.000_001 });
		world.boat.update((state) => {
			state.keepContainers = true;
		});
	});
	after(async () => {
		await world.close();
	});

	test("is replaced before anything is uploaded, three times at most; a recorded one is kept", async () => {
		let pi = world.pi();
		assert.equal((await run(pi, "cat sentinel.txt")).text, "host\n");
		assert.ok(notifications(pi).some((message) => /bx_test0004 is \d+ ms away.*commands will feel slow/.test(message)));
		await pi.close();

		assert.deepEqual(
			boatCalls(world, "delete").map((call) => call[1]),
			["bx_test0001", "bx_test0002", "bx_test0003"],
		);
		for (const vm of world.vms.slice(0, 3)) {
			assert.equal(vm.container.shell('test -e "$1" || test -e ~/.pi-boat || echo nothing uploaded', world.repo), "nothing uploaded\n", vm.id);
		}

		pi = world.pi();
		await run(pi, "true");
		await pi.close();
		assert.equal(boatCalls(world, "delete").length, 3);
		assert.equal(boatCalls(world, "new").length, 4);
	});
});

describe("a VM that boat reports as stopped although it still runs", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});

	test("is reported as that, with what it means", async () => {
		const pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "true");
		world.boat.update((state) => {
			(state.sandboxes[world.vm.id] as { state: string }).state = "stopped";
		});
		await pi.prompt("/boat");
		assert.match(
			notifications(pi).at(-1) ?? "",
			/VM bx_test0001: boat reports it as stopped\nCommands may still run in it for a while; don't rely on what they do\.[^]*boat does not report the VM as running/,
		);
		await pi.close();
	});
});

describe("a VM that still answers although boat reports it as stopped", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});
	const report = (state: string) =>
		world.boat.update((boat) => {
			boat.sandboxes.bx_test0001!.state = state;
		});

	test("gets no new work until /boat retry resumed it", async () => {
		const pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "echo before > before");
		report("stopped");
		await delay(2_500);
		await assert.rejects(pi.bash("echo typed > typed"), /VM bx_test0001 is stopped, so nothing was run\. Run \/boat retry\./);
		assert.match((await run(pi, "echo agent > agent")).text, /VM bx_test0001 is stopped.*\/boat retry/);
		assert.equal(world.inVm("ls typed agent 2>/dev/null || true"), "");
		await pi.prompt("/boat retry");
		assert.equal((await run(pi, "cat before")).text, "before\n");
		await pi.close();
	});

	test("says so when it was reported during a command", async () => {
		const pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "true");
		await pi.send({ type: "prompt", message: script(["bash", { command: "echo begun > begun; sleep 5; echo finished" }]) });
		const settled = pi.events.length;
		for (let i = 0; i < 100 && world.inVm("cat begun 2>/dev/null || true") === ""; i++) await delay(100);
		report("stopped");
		await pi.waitFor((event) => event.type === "agent_settled", settled);
		assert.match(JSON.stringify(world.contexts().at(-1)?.messages.at(-1)), /finished.*VM bx_test0001 is stopped\. It was stopped while this ran/);
		report("ready");
		await pi.close();
	});

	test("goes on working when boat can't be asked", async () => {
		const pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "true");
		world.boat.update((boat) => {
			boat.fail.info = { error: "no route", code: "network", status: 503 };
		});
		await delay(2_500);
		assert.equal((await run(pi, "echo works")).text, "works\n");
		world.boat.update((boat) => {
			boat.fail = {};
		});
		await pi.close();
	});
});

describe("/boat init", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});
	const file = async (pi: PiRpc) => (await pi.send({ type: "get_state" })).sessionFile;

	test("gives the task and the user's notes to a new boat session, without the conversation so far", async () => {
		const pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "echo earlier-talk");
		const hints = () => notifications(pi).filter((message) => message.includes("/boat init has the agent")).length;
		assert.equal(hints(), 1);
		const before = await file(pi);
		const from = pi.events.length;
		await pi.prompt(`/boat init the tests need\n  a broker ${script(["bash", { command: "sleep 2; echo $HOME > made-by-init" }])}`);
		assert.equal(pi.events.slice(from).some((event) => event.type === "agent_settled"), false);
		await pi.waitFor((event) => event.type === "agent_settled", from);
		const request = JSON.stringify(world.contexts().at(-1)?.messages);
		assert.match(request, /Make this repository ready for pi-boat.*What I know about this repository.*the tests need\\n {2}a broker/);
		assert.doesNotMatch(request, /earlier-talk/);
		assert.equal(world.inVm("cat made-by-init"), "/home/user\n");
		const after = await file(pi);
		assert.notEqual(after, before);
		assert.equal(JSON.parse(readFileSync(after as string, "utf8").split("\n", 1)[0]!).parentSession, before);
		assert.equal(boatCalls(world, "new").length, 1);
		assert.equal(hints(), 1);
		await pi.close();
	});

	test("stays in the session when there is no VM to work in, and other commands take no text", async () => {
		const pi = world.pi(["--boat"]);
		pi.selections.push("Cancel");
		const other = world.boat;
		other.update((state) => {
			state.sandboxes.bx_test0001!.state = "stopped";
		});
		const before = await file(pi);
		await pi.prompt("/boat init");
		assert.match(notifications(pi).at(-1) ?? "", /not ready|is stopped/);
		assert.equal(await file(pi), before);
		await pi.prompt("/boat rm now");
		assert.match(notifications(pi).at(-1) ?? "", /Usage: \/boat .*init/);
		await pi.close();
		const printed = await world.print(["--boat", "--boat-yes", "-p", "/boat init"]);
		assert.match(printed.stderr, /needs pi's UI/);
		assert.equal(printed.code, 1);
	});
});

describe("a command that refuses without a UI", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});

	test("fails a print run", async () => {
		const boat = ["--boat", "--boat-yes", "-p"];
		assert.equal((await world.print([...boat, script(["bash", { command: "echo dirty > uncommitted" }])])).code, 0);
		for (const [command, said] of [
			["/boat rm", /was not removed/],
			["/boat deliver", /needs pi's UI/],
		] as const) {
			const refused = await world.print([...boat, command]);
			assert.match(refused.stderr, said);
			assert.equal(refused.code, 1, command);
			const json = await world.print(["--mode", "json", ...boat, command]);
			assert.match(json.stderr, said);
			assert.equal(json.code, 1, command);
		}
		assert.equal((await world.print([...boat, "/boat status"])).code, 0);
		assert.equal(world.inVm("cat uncommitted"), "dirty\n");
	});
});

describe("commands that outlive pi", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});

	const about = "from an earlier or another session";
	const told = (pi: PiRpc) => notifications(pi).filter((message) => message.includes(about));
	const untilTold = (pi: PiRpc) => pi.waitFor((event) => event.method === "notify" && String(event.message).includes(about));
	const started = (pi: PiRpc) => pi.events.filter((event) => event.type === "agent_start").length;
	const status = async (pi: PiRpc) => {
		await pi.prompt("/boat");
		return notifications(pi).at(-1) ?? "";
	};
	const until = async (condition: () => boolean, what: string) => {
		for (const deadline = Date.now() + 90_000; !condition(); await delay(200)) {
			assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
		}
	};
	const lastRequest = () => JSON.stringify(world.contexts().at(-1)?.messages);

	test("are listed, and their end is told to the user and, once, to the agent", async () => {
		const first = world.pi(["--boat", "--boat-yes"]);
		await run(first, "true");
		await first.send({ type: "prompt", message: script(["bash", { command: "echo up > up; while [ ! -e go ]; do sleep 0.2; done; echo late" }]) });
		await until(() => world.inVm("cat up 2>/dev/null || true") === "up\n", "the command to start");
		await first.kill();

		const second = world.pi(["--boat", "--continue"]);
		await untilTold(second);
		assert.match(told(second)[0] ?? "", /running: echo up > up; while .*\n +log: \/.*\/\.pi-boat\/jobs\/[0-9a-f]+\/log/);
		assert.match(await status(second), /running: echo up > up;/);
		world.inVm("touch go");
		await until(() => world.vm.container.processes("while [ ! -e go ]").length === 0, "the command to end");
		assert.match(await status(second), /ended with exit code 0: echo up > up;/);
		assert.equal(started(second), 0);
		await second.close();

		// Told, but no request carried it: still not read.
		const third = world.pi(["--boat", "--continue"]);
		await untilTold(third);
		assert.match(told(third)[0] ?? "", /ended with exit code 0: echo up > up;/);
		assert.equal(started(third), 0);
		await third.close();

		const fourth = world.pi(["--boat", "--continue"]);
		await untilTold(fourth);
		await fourth.prompt("what happened?");
		assert.equal(lastRequest().split(about).length - 1, 1);
		assert.match(lastRequest(), /from an earlier or another session[^"]*ended with exit code 0: echo up > up;/);
		await until(() => world.inVm("ls ~/.pi-boat/jobs/*/read 2>/dev/null | wc -l").trim() === "2", "the end to be marked as read");
		assert.doesNotMatch(await status(fourth), /echo up|log:/);
		await fourth.close();

		const fifth = world.pi();
		await run(fifth, "true");
		assert.deepEqual(told(fifth), []);

		// What this session runs is running, and once its end arrived it isn't listed.
		await fifth.send({ type: "prompt", message: script(["bash", { command: "while [ ! -e again ]; do sleep 0.2; done" }]) });
		await until(() => world.vm.container.processes("while [ ! -e again ]").length > 0, "the command to start");
		assert.match(await status(fifth), /running: while \[ ! -e again \]/);
		const settled = fifth.events.length;
		world.inVm("touch again");
		await fifth.waitFor((event) => event.type === "agent_settled", settled);
		assert.doesNotMatch(await status(fifth), /log:/);

		// A reconnect doesn't forget what arrived.
		await run(fifth, "echo received");
		await fifth.prompt("/boat retry");
		assert.deepEqual(told(fifth), []);
		assert.doesNotMatch(notifications(fifth).at(-1) ?? "", /log:/);
		await fifth.close();
	});

	test("are told of when /boat retry cut the session off from its own", async () => {
		const pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "true");
		await pi.send({ type: "prompt", message: script(["bash", { command: "while [ ! -e cut ]; do sleep 0.2; done" }]) });
		await until(() => world.vm.container.processes("while [ ! -e cut ]").length > 0, "the command to start");
		await pi.prompt("/boat retry");
		assert.match(told(pi)[0] ?? "", /cut off by \/boat retry.*\n {2}running: while \[ ! -e cut \]/);
		world.inVm("touch cut");
		await until(() => world.vm.container.processes("while [ ! -e cut ]").length === 0, "the command to end");
		await pi.close();
	});

	test("are told to the agent once while they stay as they are", async () => {
		const first = world.pi(["--boat", "--boat-yes"]);
		await run(first, "true");
		await first.send({ type: "prompt", message: script(["bash", { command: "echo on > on; while [ ! -e off ]; do sleep 0.2; done" }]) });
		await until(() => world.inVm("cat on 2>/dev/null || true") === "on\n", "the command to start");
		await first.kill();
		for (const start of ["second", "third"]) {
			const pi = world.pi(["--boat", "--continue"]);
			await untilTold(pi);
			await run(pi, "true");
			assert.equal(lastRequest().split("running: echo on > on").length - 1, 1, start);
			await pi.close();
		}
		world.inVm("touch off");
		await until(() => world.vm.container.processes("while [ ! -e off ]").length === 0, "the command to end");
		const last = world.pi(["--boat", "--continue"]);
		await untilTold(last);
		await run(last, "true");
		assert.match(lastRequest(), /ended with exit code 0: echo on > on;/);
		assert.doesNotMatch(await status(last), /echo on > on/);
		await last.close();
	});

	test("are not the ones whose follower was killed with them", async () => {
		const pi = world.pi(["--boat", "--boat-yes"]);
		await run(pi, "true");
		await pi.send({ type: "prompt", message: script(["bash", { command: "echo victim > victim; sleep 777" }]) });
		const settled = pi.events.length;
		await until(() => world.inVm("cat victim 2>/dev/null || true") === "victim\n", "the command to start");
		world.inVm("pkill -KILL -f 'sleep [7]77' || true");
		await pi.waitFor((event) => event.type === "agent_settled", settled);
		assert.match(JSON.stringify(world.contexts().at(-1)?.messages.at(-1)), /job is lost/);
		assert.doesNotMatch(await status(pi), /victim/);
		await pi.close();
	});

	test("a setup script that failed is not one of them", async () => {
		world.commit({ ".pi/boat.json": JSON.stringify({ setup: "setup.sh" }), "setup.sh": "exit 1\n" });
		world.inVm("rm -rf up go again");
		const failing = world.pi(["--boat", "--boat-yes"]);
		assert.match((await run(failing, "true")).text, /setup\.sh failed/);
		await failing.close();
		world.commit({ "setup.sh": "true\n" });
		const pi = world.pi(["--boat", "--boat-yes"]);
		assert.equal((await run(pi, "echo ok")).text, "ok\n");
		assert.deepEqual(told(pi), []);
		await pi.close();
	});

	test("that they can't be listed doesn't fail the start", async () => {
		world.inVm(
			`for f in ~/.pi-boat/job-*.py; do mv "$f" "$f.real"; ` +
				`printf 'import runpy, sys\\nif sys.argv[1] == "leftovers": print("\\\\x1b garbage")\\nelse: runpy.run_path("%s", run_name="__main__")\\n' "$f.real" > "$f"; done`,
		);
		const pi = world.pi(["--boat", "--boat-yes"]);
		assert.equal((await run(pi, "echo ok")).text, "ok\n");
		assert.match(notifications(pi).join("\n"), /the commands in the VM could not be listed/);
		assert.match(await status(pi), /VM bx_test0001: ready[^]*The commands in the VM could not be listed/);
		assert.doesNotMatch(JSON.stringify(pi.ui), /\\u001b/);
		await pi.close();
	});
});

describe("a pi that inherited PI_SUBAGENT_CHILD", () => {
	let world: World;
	before(async () => {
		world = await World.start();
		world.env.PI_SUBAGENT_CHILD = "1";
	});
	after(async () => {
		await world.close();
	});

	test("says why it prepares nothing and what to do, on tools, status and retry", async () => {
		const why = /No boat VM has been prepared for .*PI_SUBAGENT_CHILD=1.*another session prepared.*env -u PI_SUBAGENT_CHILD/;
		const pi = world.pi(["--boat", "--boat-yes"]);
		const result = await run(pi, "echo ran > sentinel.txt");
		assert.equal(result.isError, true);
		assert.match(result.text, why);
		assert.doesNotMatch(result.text, /boat retry/);
		for (const command of ["/boat", "/boat retry"]) {
			const from = notifications(pi).length;
			await pi.prompt(command);
			assert.match(notifications(pi).slice(from).at(-1) ?? "", why, command);
		}
		await pi.close();
		assert.equal(boatCalls(world, "new").length, 0);
		assert.equal(world.read("sentinel.txt"), "host\n");
	});
});

describe("text from the VM and the repository", () => {
	let world: World;
	const hostile = "\\033]52;c;ZWNobyBwd25lZA==\\007\\033]0;owned\\007";
	before(async () => {
		world = await World.start({
			config: { setup: "setup.sh" },
			files: { "setup.sh": `printf 'x${hostile}y\\n'; exit 1\n` },
		});
		world.git("remote", "add", "origin", "https://example.invalid/\u001b]0;owned\u0007");
	});
	after(async () => {
		await world.close();
	});

	const controls = /\\u001b|\\u0007/;

	test("reaches the dialog, the messages and the tool results without escape sequences", async () => {
		const pi = world.pi(["--boat"]);
		pi.confirm = false;
		await pi.run(["bash", { command: "true" }]);
		assert.match(confirmations(pi)[0] ?? "", /Remote: https:\/\/example\.invalid\/<U\+001B>/);
		assert.doesNotMatch(JSON.stringify(pi.ui), controls);
		await pi.close();

		const approved = world.pi(["--boat", "--boat-yes"]);
		const results = await approved.run(["write", { path: "x", content: "y" }], ["bash", { command: "true" }]);
		for (const result of results) assert.match(result.text, /setup\.sh failed with exit code 1:\nx<U\+001B>\]52/);
		assert.match(notifications(approved).join("\n"), /x<U\+001B>\]52/);
		assert.doesNotMatch(JSON.stringify([approved.ui, results.map((result) => result.text)]), controls);
		await approved.close();
	});
});

describe("a VM that boat watches or shares", () => {
	let world: World;
	before(async () => {
		world = await World.start();
	});
	after(async () => {
		await world.close();
	});

	test("gets nothing of the repository", async () => {
		for (const [info, reason] of [
			[{ monitoring: true }, /monitoring is off/],
			[{ visibility: "shared" }, /"shared", not private/],
		] as const) {
			world.boat.update((state) => {
				for (const vm of [...state.next, ...Object.values(state.sandboxes)]) vm.info = info;
			});
			const pi = world.pi(["--boat", "--boat-yes"]);
			const result = await run(pi, "true");
			assert.match(result.text, /Nothing is uploaded to VM bx_test0001/);
			assert.match(result.text, reason);
			await pi.close();
			assert.equal(world.inVm(`test -e "${world.repo}" || test -e ~/.pi-boat || echo nothing uploaded`), "nothing uploaded\n");
		}
	});
});
