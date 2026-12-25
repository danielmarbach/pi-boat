import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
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
		assert.match(notifications(pi).at(-1) ?? "", /VM bx_test0001: stopped[\s\S]*not running, so its commits were not collected/);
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
