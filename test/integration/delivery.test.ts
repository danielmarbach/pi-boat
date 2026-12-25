import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { PiRpc } from "../fixture/pi-rpc.ts";
import { World } from "../fixture/world.ts";

const notifications = (pi: PiRpc) => pi.ui.filter((request) => request.method === "notify").map((request) => String(request.message));

const bash = async (pi: PiRpc, command: string) => {
	const [result] = await pi.run(["bash", { command }]);
	assert.equal(result?.isError, false, result?.text);
	return result?.text ?? "";
};

const work = (pi: PiRpc, name: string) => bash(pi, `echo ${name} > ${name}.txt && git add ${name}.txt && git commit -q -m 'add ${name}'`);

/** `/boat deliver`, choosing to deliver; what it said. */
async function deliver(pi: PiRpc, ...selections: string[]): Promise<string> {
	const from = notifications(pi).length;
	pi.selections.push(...selections, "Deliver");
	await pi.prompt("/boat deliver");
	return notifications(pi).slice(from).join("\n");
}

function start(world: World): PiRpc {
	return world.pi(["--boat", "--boat-yes"]);
}

/** `git verify-commit` with the test's key as the only one trusted. */
function verify(world: World, commit: string): void {
	const signers = path.join(world.directory, "signers");
	writeFileSync(signers, `someone ${world.signingKey}`);
	world.git("-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${signers}`, "verify-commit", commit);
}

const head = (world: World) => world.git("rev-parse", "HEAD").trim();
const vmHead = (world: World) => world.inVm("git rev-parse HEAD").trim();

describe("delivery, with a branch name a shell would choke on", () => {
	const branch = "it's/$(touch${IFS}pwned);x";
	let world: World;
	before(async () => {
		world = await World.start({ signing: true, branch });
	});
	after(async () => {
		await world.close();
	});

	test("collects at shutdown, delivers signed and lets the VM go on with the delivery, twice in a row", async () => {
		let pi = start(world);
		await work(pi, "one");
		// Nothing of the VM's repository may run on this machine.
		const marker = path.join(world.directory, "host-hook-ran");
		await bash(
			pi,
			`printf '#!/bin/sh\\ntouch ${marker}\\n' > .git/hooks/post-merge && cp .git/hooks/post-merge .git/hooks/post-checkout && chmod +x .git/hooks/post-* && git config core.fsmonitor 'touch ${marker} #' && git tag -a -m t evil && echo uncommitted >> sentinel.txt && echo new > untracked.txt`,
		);
		const first = vmHead(world);
		await pi.close();
		assert.equal(world.git("rev-parse", "refs/boat/bx_test0001/tip").trim(), first);
		assert.match(notifications(pi).join("\n"), /1 commit of the VM not delivered yet: \/boat deliver/);
		const base = head(world);

		pi = start(world);
		await bash(pi, "true");
		await pi.prompt("/boat status");
		assert.match(notifications(pi).at(-1) ?? "", /VM bx_test0001: ready[\s\S]*1 commit of the VM not delivered yet/);
		const said = await deliver(pi, "Show messages and diffs");
		assert.match(said, /1 commit in the VM:\n {2}[0-9a-f]{12} add one\n\n one\.txt \| 1 \+/);
		assert.match(said, /Delivered 1 commit to boat\/.*, signed and verified\./);
		const diff = pi.ui.find((request) => request.method === "editor");
		assert.match(String(diff?.prefill), /^commit [0-9a-f]{40}[\s\S]*\n {4}add one\n[\s\S]*\+one/);
		const delivered = head(world);
		assert.notEqual(delivered, first);
		assert.equal(world.git("rev-parse", `${delivered}^`).trim(), base);
		assert.equal(world.git("rev-parse", `refs/heads/boat/${branch}`).trim(), delivered);
		verify(world, delivered);
		assert.equal(world.git("log", "-1", "--format=%an <%ae>|%s"), "Host User <host@example.invalid>|add one\n");
		assert.equal(world.read("one.txt"), "one\n");
		assert.equal(world.read("sentinel.txt"), "host\n");
		assert.equal(vmHead(world), delivered);
		assert.equal(world.inVm("git status --porcelain"), " M sentinel.txt\n?? untracked.txt\n");

		await work(pi, "two");
		assert.match(await deliver(pi), /Delivered 1 commit to/);
		assert.equal(vmHead(world), head(world));
		assert.equal(world.git("rev-parse", "HEAD^").trim(), delivered);
		verify(world, head(world));
		assert.equal(world.inVm("cat sentinel.txt untracked.txt"), "host\nuncommitted\nnew\n");
		assert.equal(world.git("tag"), "");
		await pi.close();
		assert.equal(existsSync(marker), false);
		for (const folder of [world.repo, world.directory]) assert.equal(existsSync(path.join(folder, "pwned")), false);
	});
});

describe("delivery without the fast-forward", () => {
	let world: World;
	before(async () => {
		world = await World.start({ signing: true });
	});
	after(async () => {
		await world.close();
	});

	test("keeps the VM as it is, reuses the commits, and catches up once the user's branch has them", async () => {
		let pi = start(world);
		await work(pi, "one");
		const inVm = vmHead(world);
		const base = head(world);
		pi.confirm = false;
		await deliver(pi);
		const delivered = world.git("rev-parse", "boat/main").trim();
		assert.equal(head(world), base);
		assert.equal(vmHead(world), inVm);
		await deliver(pi);
		assert.equal(world.git("rev-parse", "boat/main").trim(), delivered);
		await pi.close();

		// The user takes the delivery and commits more: the next session moves the VM on to both.
		world.git("merge", "-q", "--ff-only", "boat/main");
		world.commit({ "host.txt": "later\n" });
		world.inVm("echo kept > uncommitted.txt");
		pi = start(world);
		assert.equal(await bash(pi, "git rev-parse HEAD"), `${head(world)}\n`);
		assert.equal(world.inVm("cat one.txt host.txt uncommitted.txt"), "one\nlater\nkept\n");
		assert.equal(world.inVm("git status --porcelain"), "?? uncommitted.txt\n");
		await pi.close();
	});

	test("on a branch that moved on, says how to go on, and /boat deliver works although preparation failed", async () => {
		let pi = start(world);
		await work(pi, "two");
		const inVm = vmHead(world);
		await pi.close();
		world.commit({ "other.txt": "host went on\n" });
		const before = head(world);

		pi = start(world);
		const [blocked] = await pi.run(["bash", { command: "echo ran" }]);
		assert.equal(blocked?.isError, true);
		assert.match(blocked?.text ?? "", /can't be fast-forwarded.*\/boat deliver brings the VM's commits to boat\/main/s);
		const said = await deliver(pi);
		assert.match(said, /main was not fast-forwarded: main has commits that the VM does not have\. Merge boat\/main/);
		assert.equal(head(world), before);
		assert.equal(vmHead(world), inVm);
		verify(world, world.git("rev-parse", "boat/main").trim());

		world.git("merge", "-q", "--no-edit", "boat/main");
		await pi.prompt("/boat retry");
		assert.equal(await bash(pi, "git rev-parse HEAD"), `${head(world)}\n`);
		await pi.close();
	});

	test("with commit.gpgsign false and a key, asks whether to sign", async () => {
		const pi = start(world);
		await work(pi, "four");
		world.git("config", "commit.gpgsign", "false");
		const before = world.git("for-each-ref", "refs/heads");
		assert.match(await deliver(pi), /Nothing was delivered/);
		const asked = pi.ui.findLast((request) => String(request.title).startsWith("Sign the delivered commits?"));
		assert.deepEqual(asked?.options, ["Cancel", "Sign", "Deliver unsigned"]);
		assert.equal(world.git("for-each-ref", "refs/heads"), before);

		pi.selections.push("Deliver", "Sign");
		await pi.prompt("/boat deliver");
		verify(world, head(world));

		await work(pi, "five");
		pi.selections.push("Deliver", "Deliver unsigned");
		await pi.prompt("/boat deliver");
		assert.doesNotMatch(world.git("cat-file", "commit", "HEAD"), /\ngpgsig /);
		world.git("config", "--unset", "commit.gpgsign");
		await pi.close();
	});

	test("does not fast-forward another branch that was checked out while it asked", async () => {
		const pi = start(world);
		await work(pi, "six");
		const before = head(world);
		pi.onDialog = (request) => {
			if (String(request.title).startsWith("Fast-forward ")) world.git("checkout", "-q", "-b", "elsewhere");
		};
		assert.match(await deliver(pi), /main was not fast-forwarded: your checkout is not on main/);
		assert.equal(head(world), before);
		world.git("checkout", "-q", "main");
		world.git("branch", "-q", "-D", "elsewhere");
		await pi.close();
	});

	test("a delivery that is cancelled changes nothing", async () => {
		const pi = start(world);
		await work(pi, "three");
		const before = world.git("for-each-ref", "refs/heads");
		pi.selections.push("Cancel");
		await pi.prompt("/boat deliver");
		assert.match(notifications(pi).at(-1) ?? "", /Nothing was delivered/);
		assert.equal(world.git("for-each-ref", "refs/heads"), before);
		await pi.close();
	});
});

describe("what /boat status says about the branches", () => {
	let world: World;
	before(async () => {
		world = await World.start({ signing: true });
	});
	after(async () => {
		await world.close();
	});

	const status = async (pi: PiRpc) => {
		await pi.prompt("/boat");
		return notifications(pi).at(-1) ?? "";
	};

	test("commits that are not uploaded yet, and a delivery that is not merged", async () => {
		const pi = start(world);
		await bash(pi, "true");
		assert.doesNotMatch(await status(pi), /not uploaded|does not have/);
		world.commit({ "host.txt": "later\n" });
		assert.match(await status(pi), /\n1 commit of main not uploaded yet: the next start or \/boat retry uploads them/);

		// A pi that only connects uploads nothing, so it doesn't say it will.
		world.env.PI_SUBAGENT_CHILD = "1";
		const joined = world.pi();
		delete world.env.PI_SUBAGENT_CHILD;
		await bash(joined, "true");
		assert.match(await status(joined), /\n1 commit of main not uploaded yet(\n|$)/);
		await joined.close();

		await pi.prompt("/boat retry");
		assert.doesNotMatch(notifications(pi).at(-1) ?? "", /not uploaded/);
		assert.equal(world.inVm("cat host.txt"), "later\n");

		await work(pi, "one");
		pi.confirm = false;
		await deliver(pi);
		assert.equal(pi.ui.find((request) => request.method === "confirm")?.message, "main gets the 1 commit.");
		assert.match(await status(pi), /No commits waiting for delivery\nboat\/main has 1 commit that main does not have: git merge boat\/main/);
		world.git("merge", "-q", "--ff-only", "boat/main");
		assert.doesNotMatch(await status(pi), /does not have/);
		await pi.close();
	});
});
