import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { boundedOutput, JobClient, jobLedger, type JobVm, OutputLimitError, VmConnectionError } from "../../src/jobs.ts";
import { leftoverLines } from "../../src/leftovers.ts";

/** A VM whose supervisor writes `stderr` and exits; `thrown` is what its callback threw, which would crash pi. */
function vmSaying(stderr: string) {
	const thrown: unknown[] = [];
	const vm: JobVm = {
		run: async (program) => {
			try {
				program.onStderr(Buffer.from(stderr));
			} catch (error) {
				thrown.push(error);
			}
			return 0;
		},
		problem: async () => undefined,
		bootId: () => undefined,
	};
	return { thrown, client: new JobClient(vm) };
}

const run = (client: JobClient) => client.run({ command: ["true"], cwd: "/", onData: () => {} });

const END = { boat: "end", reason: "exit", exitCode: 0, length: 0, truncated: false, survivors: false };
const line = (message: object) => `${JSON.stringify(message).replace('"boat":', '"boat": ')}\n`;

describe("what the supervisor says", () => {
	test("a malformed control line is not one, and nothing is thrown where it arrives", async () => {
		const malformed = [
			'{"boat": oops\n',
			line({ ...END, reason: "gone" }),
			line({ ...END, exitCode: "0" }),
			line({ ...END, length: -1 }),
			line({ ...END, length: 0.5 }),
			line({ ...END, truncated: "no" }),
			line({ boat: "started", boot: "b" }),
			line({ boat: "lost", why: { nested: true } }),
		];
		for (const stderr of malformed) {
			const { client, thrown } = vmSaying(stderr);
			await assert.rejects(run(client), /ended without a result/, stderr);
			assert.deepEqual(thrown, [], stderr);
		}
	});

	test("its texts can't steer the terminal", async () => {
		const hostile = "x\u001b]52;c;eA==\u0007";
		const { client } = vmSaying(line({ boat: "started", boot: "b", log: hostile }) + line(END));
		assert.equal((await run(client)).logPath, "x<U+001B>]52;c;eA==<U+0007>");
		const lost = vmSaying(line({ boat: "lost", why: hostile }));
		await assert.rejects(run(lost.client), { message: /x<U\+001B>\]52/ });
	});
});

describe("a VM that boat reports as stopped", () => {
	test("may still run the command that was being followed", async () => {
		const vm: JobVm = {
			run: async () => {
				throw new VmConnectionError("connection closed");
			},
			problem: async () => ({ kind: "stopped", message: "VM bx_x is stopped" }),
			bootId: () => undefined,
		};
		await assert.rejects(run(new JobClient(vm)), { message: /^VM bx_x is stopped, as boat reports it\. The command may still be running there/ });
	});
});

describe("the VM's list of leftover commands", () => {
	const id = "0123456789abcdef";
	const entry = { id, command: "make", state: "ended", reason: "exit", exitCode: 2, log: `/home/user/.pi-boat/jobs/${id}/log` };
	const listing = (stdout: string, ledger = jobLedger()) => {
		const vm: JobVm = {
			run: async (program) => {
				program.onStdout(Buffer.from(stdout));
				return 0;
			},
			problem: async () => undefined,
			bootId: () => undefined,
		};
		return new JobClient(vm, { ledger }).leftovers();
	};

	test("skips what is not an entry, and fails on what is not a list", async () => {
		const bad = [
			null,
			7,
			{ ...entry, id: "../../etc" },
			{ ...entry, log: "/etc/passwd" },
			{ ...entry, log: `/x\n/.pi-boat/jobs/${id}/log` },
			{ ...entry, state: "gone" },
			{ ...entry, reason: "exit", exitCode: "2" },
			{ ...entry, state: "lost", why: "because" },
		];
		assert.deepEqual(await listing(JSON.stringify([...bad, entry])), [
			{ id, command: "make", state: "ended", how: "ended with exit code 2", logPath: entry.log },
		]);
		for (const stdout of ["", "{", "{}", '"x"']) await assert.rejects(listing(stdout), stdout);
	});

	test("shows a command on one line, cut, and unable to steer the terminal", async () => {
		const command = `echo\n\tone\u001b]0;x\u0007 ${"y".repeat(10_000)}`;
		const [job] = await listing(JSON.stringify([{ ...entry, command }]));
		assert.match(job?.command ?? "", /^echo one<U\+001B>\]0;x<U\+0007> y+$/);
		assert.ok((job?.command.length ?? 0) < 600);
		const [unnamed] = await listing(JSON.stringify([{ ...entry, command: undefined }]));
		assert.match(leftoverLines([unnamed as never])[0] ?? "", new RegExp(`exit code 2: ${id}$`));
	});

	test("shows no more than twenty and counts the rest", () => {
		const job = { id, command: "c", state: "running" as const, how: "running", logPath: "l" };
		const lines = leftoverLines(Array.from({ length: 23 }, () => job));
		assert.equal(lines.length, 41);
		assert.equal(lines.at(-1), "  and 3 more");
	});

	test("is told that the session heard of a job's loss", async () => {
		const ledger = jobLedger();
		const vm: JobVm = {
			run: async (program) => {
				program.onStderr(Buffer.from(line({ boat: "lost", why: "gone" })));
				return 0;
			},
			problem: async () => undefined,
			bootId: () => undefined,
		};
		await assert.rejects(run(new JobClient(vm, { ledger })), /The job is lost/);
		assert.equal(ledger.unacknowledged.size, 1);
		assert.equal(ledger.following.size, 0);
	});

	test("lists what this session follows as running, and never as ended or lost", async () => {
		const ledger = jobLedger();
		ledger.following.add(id);
		const [followed] = await listing(JSON.stringify([entry]), ledger);
		assert.equal(followed?.how, "running");
		assert.deepEqual(await listing(JSON.stringify([{ ...entry, state: "lost", why: "supervisor" }]), ledger), []);
	});
});

describe("how much the VM may send", () => {
	test("a command whose output passes the log's cap is no longer followed, and killed", async () => {
		const actions: string[] = [];
		let sent = 0;
		const vm: JobVm = {
			run: async (program) => {
				const action = program.argv[5] as string;
				actions.push(action);
				// As a replaced supervisor: output without end.
				while (action === "start" && !program.signal.aborted && sent < 10 * 1024 * 1024) {
					sent += 64 * 1024;
					program.onStdout(new Uint8Array(64 * 1024));
				}
				program.signal.throwIfAborted();
				return 0;
			},
			problem: async () => undefined,
			bootId: () => undefined,
		};
		let received = 0;
		const running = new JobClient(vm, { logCapBytes: 1024 * 1024 }).run({
			command: ["yes"],
			cwd: "/",
			onData: (bytes) => (received += bytes.length),
		});
		await assert.rejects(running, OutputLimitError);
		assert.equal(received, 1024 * 1024 + 64 * 1024);
		assert.deepEqual(actions, ["start", "kill"]);
	});

	test("output that is collected is bounded", async () => {
		const run = (chunks: number) =>
			boundedOutput(1024 * 1024, new AbortController().signal, async (signal, keep) => {
				const output: Uint8Array[] = [];
				const onStdout = keep(output);
				for (let chunk = 0; chunk < chunks; chunk++) onStdout(new Uint8Array(512 * 1024));
				signal.throwIfAborted();
				return Buffer.concat(output).length;
			});
		assert.equal(await run(2), 1024 * 1024);
		await assert.rejects(run(3), /The VM sent more than 1 MB of output/);
	});
});
