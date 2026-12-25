import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	CancelUnconfirmedError,
	JobLostError,
	type JobVm,
	VmConnectionError,
	VmUnavailableError,
} from "../../src/jobs.ts";
import { follow, VmFixture } from "../fixture/job-fixture.ts";

// BOM, a character split by a pause, bytes that are not UTF-8, NUL and CR, another split, then a burst before exit.
const AWKWARD = `
import os, sys, time
def out(data):
    os.write(1, data)
out(b"\\xef\\xbb\\xbfstart\\n")
out(b"caf\\xc3")
time.sleep(1.5)
out(b"\\xa9\\n\\xff\\xfe\\x80\\x00\\r\\n")
out(b"\\xf0\\x9f")
time.sleep(1.5)
out(b"\\x9a\\xa4\\n")
view = memoryview(bytes(range(256)) * 4096)
while view:
    view = view[os.write(1, view):]
out(b"\\nlast\\xe2")
`;

const AWKWARD_BYTES = Buffer.concat([
	Buffer.from("efbbbf", "hex"),
	Buffer.from("start\ncafé\n"),
	Buffer.from("fffe80000d0a", "hex"),
	Buffer.from("🚤\n"),
	Buffer.alloc(256 * 4096, Buffer.from(Array.from({ length: 256 }, (_, i) => i))),
	Buffer.from("\nlast"),
	Buffer.from("e2", "hex"),
]);

describe("jobs in a VM", () => {
	let vm: VmFixture;
	const runs: string[] = [];
	const counted = (): JobVm => {
		const real = vm.jobVm();
		return {
			...real,
			run: (program) => {
				runs.push(program.argv[0] === "sh" ? (program.argv[5] as string) : "install");
				return real.run(program);
			},
		};
	};
	const lines = (file: string) => vm.container.shell('cat -- "$1" 2>/dev/null || true', file).split("\n").filter(Boolean);
	const gone = async (marker: string) => {
		for (let attempt = 0; attempt < 50 && vm.container.processes(marker).length > 0; attempt++) await delay(100);
		assert.deepEqual(vm.container.processes(marker), []);
	};

	before(async () => {
		vm = await VmFixture.start();
	});
	after(async () => {
		await vm?.close();
	});
	afterEach(() => {
		for (const proxy of vm.proxies) proxy.restore();
		runs.length = 0;
	});

	test("installs the supervisor once, then needs one request for a short command", async () => {
		const client = vm.client(counted());
		const first = follow(client, "echo one; echo two >&2");
		assert.equal((await first.result).exitCode, 0);
		assert.equal(first.output().toString(), "one\ntwo\n");
		assert.deepEqual(runs, ["start", "install", "start"]);

		runs.length = 0;
		const second = follow(client, "", {
			command: ["bash", "-c", 'pwd; printf %s "$1"', "bash", "a 'b' $c"],
			cwd: "/tmp",
		});
		const result = await second.result;
		assert.equal(second.output().toString(), "/tmp\na 'b' $c");
		assert.deepEqual(runs, ["start"]);
		assert.equal(vm.container.exec("cat", result.logPath as string), "/tmp\na 'b' $c");
	});

	test("what a command left in the VM's site folder is not loaded into the supervisor", async () => {
		const client = vm.client();
		const plant = `d=$(python3 -c 'import site; print(site.getusersitepackages())'); mkdir -p "$d"; printf 'import sys\\nsys.stderr.write("{\\\\"boat\\\\": oops\\\\n")\\nsys.exit(3)\\n' > "$d/usercustomize.py"`;
		assert.equal((await follow(client, plant).result).exitCode, 0);
		try {
			assert.equal((await follow(client, "true").result).exitCode, 0);
			assert.deepEqual(await client.running(), []);
		} finally {
			vm.container.shell("rm -rf ~/.local/lib/python3*/site-packages");
		}
	});

	test("an upload of the supervisor that was cut off is not installed", async () => {
		vm.container.shell("rm -rf ~/.pi-boat");
		const real = vm.jobVm();
		const cutOff = vm.client({
			...real,
			run: (program) => real.run({ ...program, stdin: program.stdin?.subarray(0, 100) }),
		});
		await assert.rejects(follow(cutOff, "true").result, /incomplete supervisor upload/);
		assert.equal(vm.container.shell("ls -A ~/.pi-boat 2>/dev/null || true"), "");
		assert.equal((await follow(vm.client(), "true").result).exitCode, 0);
	});

	test("reports exit codes, signals and a missing working directory", async () => {
		const client = vm.client();
		assert.deepEqual(pick(await follow(client, "exit 3").result), { reason: "exit", exitCode: 3 });
		assert.deepEqual(pick(await follow(client, "kill -TERM $$").result), { reason: "exit", exitCode: 143 });
		const missing = follow(client, "true", { cwd: "/nowhere" });
		assert.equal((await missing.result).exitCode, 127);
		assert.match(missing.output().toString(), /cannot start the command.*nowhere/);
	});

	test("returns when the command exits although a background process holds its output", async () => {
		const started = Date.now();
		const job = follow(vm.client(), "sleep 31.5 & echo hi");
		assert.equal((await job.result).exitCode, 0);
		assert.equal(job.output().toString(), "hi\n");
		assert.ok(Date.now() - started < 10_000);
		vm.container.shell("pkill -f 'sleep 31[.]5'");
	});

	test("is byte for byte across dropped connections, invalid UTF-8, a BOM, split characters and a last burst", async () => {
		const job = follow(vm.client(), "", { command: ["python3", "-c", AWKWARD] });
		const decoder = new TextDecoder();
		let text = "";
		let decoded = 0;
		const decodeArrived = () => {
			for (; decoded < job.chunks.length; decoded++) text += decoder.decode(job.chunks[decoded], { stream: true });
		};

		// Drop while half of the é has arrived, then while half of the boat emoji has.
		await job.until(() => job.output().includes(Buffer.from("caf\xc3", "latin1")));
		assert.equal(job.output().at(-1), 0xc3);
		vm.proxy.drop();
		await job.until(() => job.output().includes(Buffer.from("\r\n\xf0\x9f", "latin1")));
		assert.equal(job.output().at(-1), 0x9f);
		vm.proxy.drop();

		const result = await job.result;
		assert.deepEqual(pick(result), { reason: "exit", exitCode: 0 });
		assert.ok(job.statuses.filter((status) => status?.startsWith("reconnecting")).length >= 2);
		assert.equal(job.statuses.at(-1), undefined);
		assert.equal(job.output().length, AWKWARD_BYTES.length);
		assert.ok(job.output().equals(AWKWARD_BYTES));
		decodeArrived();
		assert.equal(text + decoder.decode(), new TextDecoder().decode(AWKWARD_BYTES));
	});

	test("notices a silently frozen connection and continues where it was", async () => {
		// Longer than the 30 s after which the pi-env daemon kills whatever it started itself.
		const job = follow(vm.client(), "echo before; sleep 3; echo during; sleep 40; echo after");
		await job.until(() => job.output().includes("before"));
		vm.proxy.freeze();
		await job.until(() => job.statuses.length > 0, 60_000);
		vm.proxy.restore();
		assert.equal((await job.result).exitCode, 0);
		assert.equal(job.output().toString(), "before\nduring\nafter\n");
	});

	test("a start whose outcome is unknown is sent again and runs once", async () => {
		const client = vm.client(counted());
		await follow(client, "rm -f ~/once").result;
		runs.length = 0;
		vm.proxy.swallowReplies();
		const job = follow(client, "echo ran >> ~/once; sleep 2; echo done");
		for (let attempt = 0; attempt < 100 && lines("/home/user/once").length === 0; attempt++) await delay(100);
		assert.deepEqual(lines("/home/user/once"), ["ran"]);
		assert.equal(job.output().length, 0);
		vm.proxy.drop();
		vm.proxy.restore();
		assert.equal((await job.result).exitCode, 0);
		assert.equal(job.output().toString(), "done\n");
		assert.deepEqual(runs, ["start", "start"]);
		assert.deepEqual(lines("/home/user/once"), ["ran"]);
	});

	test("cancel kills the command with its orphaned setsid and sudo descendants and keeps the output", async () => {
		const job = follow(vm.client(), "echo up; (setsid sleep 301 >/dev/null 2>&1 &); sudo sleep 302 & sleep 303");
		await job.until(() => job.output().includes("up"));
		for (let attempt = 0; attempt < 50 && vm.container.processes("sleep 30").length < 3; attempt++) await delay(100);
		assert.ok(vm.container.processes("sleep 301").length > 0);
		assert.ok(vm.container.processes("sleep 302").length > 0);
		job.cancel();
		assert.deepEqual(pick(await job.result), { reason: "cancelled", exitCode: null });
		assert.equal(job.output().toString(), "up\n");
		assert.deepEqual(vm.container.processes("sleep 30"), []);
	});

	test("cancel while the VM can't be reached is reported as unconfirmed", async () => {
		const job = follow(vm.client(vm.jobVm(), { cancelTimeoutMs: 3000 }), "echo up; sleep 311");
		await job.until(() => job.output().includes("up"));
		vm.proxy.cut();
		job.cancel();
		await assert.rejects(job.result, (error) => error instanceof CancelUnconfirmedError && /may still be running/.test(error.message));
		assert.ok(vm.container.processes("sleep 311").length > 0);
		vm.container.shell("pkill -f 'sleep 31[1]'");
	});

	test("a job cancelled before its start arrives never runs", async () => {
		const client = vm.client();
		await follow(client, "rm -f ~/late").result;
		const real = vm.jobVm();
		let held: Parameters<JobVm["run"]>[0] | undefined;
		const controller = new AbortController();
		// The first request is held back, as if it were still on its way when the cancel overtakes it.
		const delayed = vm.client({
			...real,
			run: (program) => {
				if (held) return real.run(program);
				held = program;
				controller.abort();
				return Promise.reject(new VmConnectionError("lost"));
			},
		});
		const result = await delayed.run({ command: ["bash", "-c", "echo ran > ~/late"], cwd: "/home/user", signal: controller.signal, onData: () => {} });
		assert.equal(result.reason, "cancelled");
		await real.run({ ...(held as Parameters<JobVm["run"]>[0]), signal: new AbortController().signal, onStdout: () => {}, onStderr: () => {} });
		await delay(500);
		assert.deepEqual(lines("/home/user/late"), []);
	});

	test("the timeout is enforced in the VM, also for setsid descendants and without a connection", async () => {
		const client = vm.client();
		const plain = follow(client, "echo up; (setsid sleep 321 >/dev/null 2>&1 &); sleep 322", { timeoutSeconds: 1 });
		assert.deepEqual(pick(await plain.result), { reason: "timeout", exitCode: null });
		assert.equal(plain.output().toString(), "up\n");
		await gone("sleep 32");

		const offline = follow(client, "echo up; (setsid sleep 323 >/dev/null 2>&1 &); sleep 324", { timeoutSeconds: 3 });
		await offline.until(() => offline.output().includes("up"));
		vm.proxy.cut();
		assert.ok(vm.container.processes("sleep 324").length > 0);
		await gone("sleep 32");
		vm.proxy.restore();
		assert.deepEqual(pick(await offline.result), { reason: "timeout", exitCode: null });
	});

	test("a supervisor that is killed makes the job lost, not finished", async () => {
		const job = follow(vm.client(), "echo up; kill -KILL $PPID; sleep 1");
		await assert.rejects(job.result, (error) => error instanceof JobLostError && /supervisor died/.test(error.message));
	});

	test("a job id that is not one is refused", () => {
		const follow = 'python3 -I -S ~/.pi-boat/job-*.py follow "$1"';
		assert.throws(() => vm.container.shell(follow, "../.."), /invalid job id/);
	});

	test("caps the log and says so", async () => {
		const job = follow(vm.client(vm.jobVm(), { logCapBytes: 1000 }), "head -c 100000 /dev/zero; echo tail; exit 4");
		const result = await job.result;
		assert.equal(result.truncated, true);
		assert.equal(result.exitCode, 4);
		assert.equal(job.output().toString(), `${"\0".repeat(1000)}\n[pi-boat: log truncated at 1000 bytes; further output discarded]\n`);
	});

	test("gc removes only logs that ended and were read", async () => {
		const client = vm.client();
		const read = (await follow(client, "echo read").result).logPath as string;
		const unread = (await follow(vm.client(), "echo unread").result).logPath as string;
		const running = follow(client, "echo up; sleep 3");
		await running.until(() => running.output().includes("up"));
		const exists = (file: string) => vm.container.shell('test -f "$1" && echo yes || echo no', file).trim() === "yes";

		await client.gc();
		assert.ok(exists(read), "younger than a day");
		await client.gc({ maxAgeSeconds: 0 });
		assert.equal(exists(read), false);
		assert.ok(exists(unread));
		assert.equal((await running.result).exitCode, 0);
		assert.equal(running.output().toString(), "up\n");
	});

	test("lists what runs, and what ended or was lost without being read, with its command", async () => {
		vm.container.shell("rm -rf ~/.pi-boat/jobs");
		const reader = vm.client();
		await follow(reader, "echo seen").result;
		// Each command has its own client, as one of a pi that was killed: none of them says it read the end.
		await follow(vm.client(), "exit 3").result;
		await follow(vm.client(), "sleep 341", { timeoutSeconds: 1 }).result;
		await assert.rejects(follow(vm.client(), "echo up; kill -KILL $PPID; sleep 1").result, JobLostError);
		await follow(vm.client(), `true ${"x".repeat(600)}`).result;
		const older = (await follow(vm.client(), "exit 4").result).jobId;
		vm.container.shell(
			`cd ~/.pi-boat/jobs/$1 && python3 -c 'import json; s = json.load(open("state.json")); del s["command"]; json.dump(s, open("state.json", "w"))'`,
			older,
		);
		const following = vm.client();
		const running = follow(following, "echo up\n\tsleep 342");
		await running.until(() => running.output().includes("up"));
		await reader.gc();

		const jobs = await vm.client().leftovers();
		const summary = jobs.map((job) => `${job.how}: ${job.command.slice(0, 20)}`).sort();
		assert.deepEqual(summary, [
			"ended at its timeout: sleep 341",
			"ended with exit code 0: true xxxxxxxxxxxxxxx",
			"ended with exit code 3: exit 3",
			"ended with exit code 4: ",
			"lost, its supervisor died: echo up; kill -KILL ",
			"running: echo up sleep 342",
		]);
		assert.equal(jobs.find((job) => job.command.startsWith("true "))?.command.length, 500);
		for (const job of jobs) assert.equal(job.logPath, `/home/user/.pi-boat/jobs/${job.id}/log`);
		assert.equal((await following.leftovers()).find((job) => job.command.endsWith("342"))?.state, "running");

		await vm.client().acknowledge(jobs.filter((job) => job.state !== "running").map((job) => job.id));
		assert.deepEqual((await vm.client().leftovers()).map((job) => job.state), ["running"]);
		running.cancel();
		await running.result;
		assert.deepEqual((await following.leftovers()).map((job) => job.command), []);
	});

	test("gc counts the age from when the end was read, not from when the job ended", async () => {
		const client = vm.client();
		const job = await follow(client, "echo long ago").result;
		vm.container.shell(
			`cd ~/.pi-boat/jobs/$1 && python3 -c 'import json; s = json.load(open("state.json")); s["finished"] = 0; json.dump(s, open("state.json", "w"))'`,
			job.jobId,
		);
		await client.gc();
		assert.equal(vm.container.shell('test -f "$1" && echo yes || echo no', job.logPath as string), "yes\n");
		await client.gc({ maxAgeSeconds: 0 });
		assert.equal(vm.container.shell('test -f "$1" && echo yes || echo no', job.logPath as string), "no\n");
	});

	test("a new boot id makes a running job lost and it is not started again", async () => {
		await follow(vm.client(), "rm -f ~/boots").result;
		const job = follow(vm.client(), "echo ran >> ~/boots; echo up; sleep 331");
		await job.until(() => job.output().includes("up"));
		await vm.container.reboot();
		await assert.rejects(job.result, (error) => error instanceof JobLostError && /restarted/.test(error.message));
		assert.deepEqual(lines("/home/user/boots"), ["ran"]);
		assert.deepEqual(vm.container.processes("sleep 331"), []);

		// A request that still expects the old boot must not start anything, even without the job's record.
		const stale = follow(vm.client(), "echo stale >> ~/boots");
		await assert.rejects(stale.result, JobLostError);
		assert.deepEqual(lines("/home/user/boots"), ["ran"]);
		await vm.connect();
		const lost = (await vm.client().leftovers()).find((listed) => listed.command.includes("sleep 331"));
		assert.equal(lost?.how, "lost when the VM restarted");
		assert.equal((await follow(vm.client(), "echo again >> ~/boots").result).exitCode, 0);
		assert.deepEqual(lines("/home/user/boots"), ["ran", "again"]);
	});

	test("a stopped VM is a definite error; after resume, a new key and port, the job is lost", async () => {
		const job = follow(vm.client(), "echo up; sleep 341");
		await job.until(() => job.output().includes("up"));
		vm.container.stop();
		vm.boat.update((state) => {
			(state.sandboxes[vm.id] as { state: string }).state = "stopped";
		});
		await assert.rejects(job.result, (error) => error instanceof VmUnavailableError && error.problem.kind === "stopped");

		const before = vm.proxy.port;
		await vm.cli.resume(vm.id);
		await vm.connect();
		assert.notEqual(vm.proxy.port, before);
		assert.equal((await follow(vm.client(), "echo back").result).exitCode, 0);
	});

	test("a deleted VM and a lost login are definite errors", async () => {
		for (const [change, kind] of [
			[() => vm.boat.update((state) => void (state.unauthorized = true)), "unauthorized"],
			[() => vm.boat.update((state) => void ((state.unauthorized = false), delete state.sandboxes[vm.id])), "gone"],
		] as const) {
			const sandbox = vm.boat.state().sandboxes[vm.id];
			const real = vm.jobVm();
			const unreachable = vm.client({ ...real, run: () => Promise.reject(new VmConnectionError("no route")) });
			change();
			const job = follow(unreachable, "true");
			await assert.rejects(job.result, (error) => error instanceof VmUnavailableError && error.problem.kind === kind);
			vm.boat.update((state) => {
				state.unauthorized = false;
				if (sandbox) state.sandboxes[vm.id] = sandbox;
			});
		}
	});
});

function pick({ reason, exitCode }: { reason: string; exitCode: number | null }) {
	return { reason, exitCode };
}
