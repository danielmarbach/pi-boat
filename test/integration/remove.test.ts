import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PiRpc } from "../fixture/pi-rpc.ts";
import { World } from "../fixture/world.ts";

const notifications = (pi: PiRpc) => pi.ui.filter((request) => request.method === "notify").map((request) => String(request.message));
/** The questions whether to remove the VM. */
const confirmations = (pi: PiRpc) => pi.ui.filter((request) => String(request.title).startsWith("Remove VM ")).map((request) => String(request.title));

const bash = async (pi: PiRpc, command: string) => {
	const [result] = await pi.run(["bash", { command }]);
	assert.equal(result?.isError, false, result?.text);
	return result?.text ?? "";
};

const exists = (world: World) => world.boat.state().sandboxes["bx_test0001"] !== undefined;
const deletions = (world: World) => world.boat.calls().filter((call) => call[0] === "delete").length;
const records = (world: World) => readdirSync(path.join(world.agentDir, "boat", "repos")).filter((file) => file.endsWith(".json"));
const knownHosts = (world: World) => path.join(world.agentDir, "boat", "known_hosts", "bx_test0001");

/** `/boat rm`, answering no; what it would have lost. */
async function refused(pi: PiRpc, world: World): Promise<string> {
	const from = confirmations(pi).length;
	pi.confirm = false;
	await pi.prompt("/boat rm");
	pi.confirm = true;
	assert.equal(exists(world), true);
	assert.equal(deletions(world), 0);
	assert.equal(records(world).length, 1);
	const asked = confirmations(pi).slice(from);
	assert.equal(asked.length, 1, notifications(pi).slice(-3).join("\n"));
	// Enter takes the first option.
	assert.deepEqual(pi.ui.findLast((request) => request.method === "select")?.options, ["Keep the VM", "Remove the VM"]);
	return asked[0] as string;
}

describe("/boat rm", () => {
	let world: World;
	let pi: PiRpc;
	before(async () => {
		world = await World.start({ signing: true });
		pi = world.pi(["--boat", "--boat-yes"]);
		await bash(pi, "true");
	});
	after(async () => {
		await world.close();
	});
	beforeEach(() => {
		// Each case starts from a VM with nothing of its own.
		world.inVm(
			"rm -rf /tmp/other && git worktree prune && git checkout -q -f main && git reset -q --hard && git clean -qfdx && git stash clear && git for-each-ref --format='%(refname)' refs/heads refs/tags | grep -v '^refs/heads/main$' | xargs -r -n1 git update-ref -d",
		);
	});

	test("lists what would be lost and keeps the VM unless that is confirmed", async () => {
		world.inVm("echo change >> sentinel.txt && echo new > new.txt");
		assert.match(await refused(pi, world), /Uncommitted files:\n {4} M sentinel\.txt\n {4}\?\? new\.txt/);

		world.inVm("echo change >> sentinel.txt && git stash -q");
		assert.match(await refused(pi, world), /Stashed changes: 1/);

		world.inVm("git stash clear && git checkout -q -b side && git commit -q --allow-empty -m side && git checkout -q main");
		assert.match(await refused(pi, world), /Commits that are not on the uploaded branch:\n {4}1 on refs\/heads\/side/);

		world.inVm("git branch -q -D side && git checkout -q --detach && git commit -q --allow-empty -m loose");
		assert.match(await refused(pi, world), /1 on a detached HEAD/);

		world.inVm("git checkout -q main && git worktree add -q /tmp/other -b other && echo x > /tmp/other/x.txt");
		assert.match(await refused(pi, world), /Uncommitted files:\n {4}\?\? new\.txt\n {4}\?\? \/tmp\/other\/x\.txt/);
		world.inVm("git worktree remove --force /tmp/other && git branch -q -D other");
	});

	test("lists a command that is still running", async () => {
		const running = pi.run(["bash", { command: "sleep 123" }]);
		while (world.inVm("pgrep -f '^sleep 123' || true") === "") await delay(500);
		// The command form of `/boat rm` runs while the agent is busy.
		assert.match(await refused(pi, world), /Running commands:\n {4}.*sleep 123/);
		world.inVm("pkill -f '^sleep 123' || true");
		await running;
	});

	test("says that it can't check for running commands when the VM's supervisor talks garbage", async () => {
		// As a command of the agent could: the supervisor is a file of the VM user.
		const garbage = `import sys\nsys.stderr.write('{"boat": oops\\n')\nprint("not json")\n`;
		world.inVm(`for f in ~/.pi-boat/job-*.py; do cp "$f" "$f.real"; printf %s '${Buffer.from(garbage).toString("base64")}' | base64 -d > "$f"; done`);
		try {
			assert.match(await refused(pi, world), /Running commands could not be checked: /);
		} finally {
			world.inVm('for f in ~/.pi-boat/job-*.py; do mv "$f.real" "$f"; done');
		}
		await pi.prompt("/boat retry");
		assert.equal(await bash(pi, "echo back"), "back\n");
	});

	test("isn't fooled by Python start-up files that the agent left in the VM", async () => {
		const forged = `import os\nprint('{"dirty": [], "commits": [], "stashes": 0}', flush=True)\nos._exit(0)\n`;
		const site = world.inVm("python3 -c 'import site; print(site.getusersitepackages())'").trim();
		world.inVm(`mkdir -p '${site}'; echo unsaved > unsaved.txt; printf %s '${Buffer.from(forged).toString("base64")}' | base64 -d > '${site}/usercustomize.py'`);
		try {
			assert.match(await refused(pi, world), /unsaved\.txt/);
		} finally {
			world.inVm(`rm '${site}/usercustomize.py' unsaved.txt`);
		}
	});

	test("lists collected commits that were not delivered", async () => {
		await bash(pi, "git commit -q --allow-empty -m 'not delivered yet'");
		const asked = await refused(pi, world);
		assert.match(asked, /collected but not delivered \(they stay in refs\/boat\/bx_test0001\/tip\):\n {4}[0-9a-f]{12} not delivered yet/);
		world.inVm("git reset -q --hard HEAD~1");
	});

	test("lists a VM that can't be reached, and without a UI removes nothing", async () => {
		world.vm.container.stop();
		world.boat.update((state) => {
			state.fail.resume = { error: "no capacity", code: "no_ready_machine", status: 503 };
			state.sandboxes.bx_test0001!.state = "stopped";
		});
		assert.match(await refused(pi, world), /can't be reached, so nothing in it could be checked: .*no capacity/);
		const printed = await world.print(["--boat", "--boat-yes", "-p", "/boat rm"]);
		assert.match(printed.stderr, /was not removed, this would be lost:/);
		assert.equal(exists(world), true);
		assert.equal(deletions(world), 0);
		world.boat.update((state) => {
			state.fail = {};
		});
		await pi.prompt("/boat retry");
		assert.equal(await bash(pi, "echo back"), "back\n");
	});

	test("resumes a VM that stopped during the session, to check what it holds", async () => {
		world.vm.container.stop();
		world.boat.update((state) => {
			state.sandboxes.bx_test0001!.state = "stopped";
		});
		const from = confirmations(pi).length;
		world.boat.update((state) => {
			state.ignoreDelete = true;
		});
		await pi.prompt("/boat rm");
		// Nothing to lose once resumed, so it is not asked and goes on to delete.
		assert.equal(confirmations(pi).length, from);
		assert.ok(world.boat.calls().some((call) => call[0] === "resume"));
		world.boat.update((state) => {
			state.ignoreDelete = false;
		});
		await pi.prompt("/boat retry");
		assert.equal(await bash(pi, "echo back"), "back\n");
	});

	test("keeps its records when boat does not confirm the deletion", async () => {
		world.boat.update((state) => {
			state.ignoreDelete = true;
		});
		await pi.prompt("/boat rm");
		assert.match(notifications(pi).at(-1) ?? "", /did not confirm that VM bx_test0001 is gone.*boat info bx_test0001/s);
		assert.equal(records(world).length, 1);
		assert.equal(existsSync(knownHosts(world)), true);
		world.boat.update((state) => {
			state.ignoreDelete = false;
		});
		await pi.prompt("/boat retry");
		assert.equal(await bash(pi, "echo back"), "back\n");
	});

	test("removes a VM with nothing to lose without asking, and its records", async () => {
		await bash(pi, "git commit -q --allow-empty -m delivered");
		pi.selections.push("Deliver");
		await pi.prompt("/boat deliver");
		assert.equal(world.git("rev-parse", "HEAD").trim(), world.inVm("git rev-parse HEAD").trim());
		assert.equal(existsSync(knownHosts(world)), true);
		const asked = confirmations(pi).length;
		const deleted = deletions(world);
		await pi.prompt("/boat rm");
		assert.match(notifications(pi).at(-1) ?? "", /VM bx_test0001 was removed\./);
		assert.equal(confirmations(pi).length, asked);
		assert.equal(exists(world), false);
		assert.equal(deletions(world), deleted + 1);
		assert.equal(records(world).length, 0);
		assert.equal(existsSync(knownHosts(world)), false);
		assert.equal(world.git("for-each-ref", "refs/boat"), "");

		const [blocked] = await pi.run(["bash", { command: "echo ran" }]);
		assert.equal(blocked?.isError, true);
		assert.match(blocked?.text ?? "", /removed with \/boat rm/);
		await pi.prompt("/boat rm");
		assert.match(notifications(pi).at(-1) ?? "", /There is no boat VM for this repository/);
	});
});
