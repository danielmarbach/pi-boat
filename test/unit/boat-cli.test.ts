import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
	BoatCli,
	BoatError,
	BoatGoneError,
	BoatLimitError,
	BoatPlanError,
	BoatStoppedError,
	BoatUnauthorizedError,
	boatError,
	uploadRefusal,
	vmProblem,
} from "../../src/boat-cli.ts";
import { type FakeBoat, installFakeBoat } from "../fixture/fake-boat-install.ts";

describe("BoatCli against the fake boat", () => {
	let directory: string;
	let fake: FakeBoat;
	let cli: BoatCli;
	const options = { name: "pi-boat repo; $(x)", type: "default", ttlSeconds: 7200 } as const;

	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), "pi-boat-test-"));
		fake = installFakeBoat(directory, {
			next: [{ id: "bx_new00001", endpoints: ["192.0.2.1:19052", "192.0.2.2:19060"] }],
		});
		cli = new BoatCli({ command: fake.command });
	});
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test("creates a private VM from JSON Lines and reports its id as soon as it exists", async () => {
		const ids: string[] = [];
		assert.equal(await cli.create(options, (id) => ids.push(id)), "bx_new00001");
		assert.deepEqual(ids, ["bx_new00001"]);
		const vm = await cli.info("bx_new00001");
		assert.equal(vm.state, "ready");
		assert.equal(vm.sshEndpoint, "192.0.2.1:19052");
		assert.equal(vm.monitoring, false);
		assert.deepEqual(fake.calls()[0], [
			"new", "--type", "default", "--ttl", "7200", "--personal", "--no-env", "--no-monitoring",
			"--name", options.name, "--json",
		]);
	});

	test("names the VM that was created and then failed", async () => {
		fake.update((state) => {
			state.fail.new = { error: "cloning failed", afterCreate: true };
		});
		const ids: string[] = [];
		await assert.rejects(
			cli.create(options, (id) => ids.push(id)),
			(error) => error instanceof BoatError && error.sandboxId === "bx_new00001" && /cloning failed.*bx_new00001/.test(error.message),
		);
		assert.deepEqual(ids, ["bx_new00001"]);
	});

	test("turns error events into typed errors", async () => {
		for (const [failure, type] of [
			[{ code: "trial_machine_class_not_allowed", status: 403, error: "not on the trial" }, BoatPlanError],
			[{ code: "trial_compute_limit_reached", status: 429, error: "used up" }, BoatLimitError],
		] as const) {
			fake.update((state) => {
				state.fail.new = failure;
			});
			await assert.rejects(cli.create(options, () => assert.fail("nothing was created")), type);
		}
		await assert.rejects(cli.info("bx_missing"), (error) => error instanceof BoatGoneError && error.status === 404);
		fake.update((state) => {
			state.unauthorized = true;
		});
		await assert.rejects(cli.info("bx_missing"), BoatUnauthorizedError);
	});

	test("resumes, extends, deletes and sees the new address after a resume", async () => {
		await cli.create(options, () => {});
		fake.update((state) => {
			(state.sandboxes.bx_new00001 as { state: string }).state = "stopped";
		});
		assert.equal((await cli.info("bx_new00001")).state, "stopped");
		await assert.rejects(cli.exec("bx_new00001", ["true", "x"]), BoatStoppedError);
		await cli.resume("bx_new00001");
		assert.deepEqual(fake.calls().at(-1), ["resume", "bx_new00001", "--no-env", "--json"]);
		assert.equal((await cli.info("bx_new00001")).sshEndpoint, "192.0.2.2:19060");
		await cli.extend("bx_new00001", 600);
		assert.equal(fake.state().sandboxes.bx_new00001?.ttlSeconds, 600);
		await cli.delete("bx_new00001");
		await assert.rejects(cli.info("bx_new00001"), BoatGoneError);
		assert.deepEqual(fake.calls().at(-2), ["delete", "bx_new00001", "--yes", "--json"]);
	});

	test("says when the VM is certainly unusable", async () => {
		await cli.create(options, () => {});
		const problem = () => vmProblem(cli, "bx_new00001");
		assert.equal(await problem(), undefined);
		fake.update((state) => {
			(state.sandboxes.bx_new00001 as { state: string }).state = "stopped";
		});
		assert.equal((await problem())?.kind, "stopped");
		fake.update((state) => {
			state.fail.info = { error: "try later", code: "service_unavailable", status: 503 };
		});
		await assert.rejects(problem(), BoatError);
		fake.update((state) => {
			state.fail = {};
			state.unauthorized = true;
		});
		assert.equal((await problem())?.kind, "unauthorized");
		fake.update((state) => {
			state.unauthorized = false;
			state.sandboxes = {};
		});
		assert.equal((await problem())?.kind, "gone");
	});

	test("refuses ids that could be read as options", async () => {
		for (const id of ["--yes", "", "a b", "../x"]) await assert.rejects(cli.delete(id), /Not a VM id/);
		assert.throws(() => fake.calls(), /ENOENT/);
	});

	test("reports a failing or missing executable", async () => {
		const broken = path.join(directory, "broken");
		await writeFile(broken, "#!/bin/sh\necho 'no such flag' >&2\nexit 2\n", { mode: 0o755 });
		await assert.rejects(new BoatCli({ command: broken }).info("bx_1"), /exit code 2: no such flag/);
		await assert.rejects(new BoatCli({ command: path.join(directory, "none") }).info("bx_1"), /could not be run/);
	});
});

test("reads a failure that comes without an event", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "pi-boat-test-"));
	const command = path.join(directory, "boat");
	await writeFile(
		command,
		`#!/bin/sh\necho '{"code":"not_found","status":404,"error":"not found (404). check the sandbox ID"}'\nexit 1\n`,
		{ mode: 0o755 },
	);
	await assert.rejects(new BoatCli({ command }).info("bx_1"), BoatGoneError);
	await rm(directory, { recursive: true, force: true });
});

test("classifies the documented error codes", () => {
	const kind = (code: string, status?: number) => boatError("x", { code, status }).constructor;
	assert.equal(kind("unauthorized", 401), BoatUnauthorizedError);
	assert.equal(kind("billing_required", 402), BoatPlanError);
	assert.equal(kind("machine_class_plan_required", 403), BoatPlanError);
	assert.equal(kind("member_limit_reached", 429), BoatLimitError);
	assert.equal(kind("rate_limited", 429), BoatLimitError);
	assert.equal(kind("team_member_cap_reached", 402), BoatLimitError);
	assert.equal(kind("not_found", 404), BoatGoneError);
	assert.equal(kind("machine_not_running", 409), BoatStoppedError);
	assert.equal(kind("sandbox_bound", 403), BoatError);
});

test("uploads only into a VM that boat says is unmonitored and private", () => {
	const refusal = (monitoring: boolean | undefined, visibility?: string) => uploadRefusal({ monitoring, visibility });
	assert.equal(refusal(false), undefined);
	assert.equal(refusal(false, "private"), undefined);
	assert.match(refusal(true) ?? "", /monitoring is off/);
	assert.match(refusal(undefined) ?? "", /monitoring is off/);
	assert.match(refusal(false, "shared") ?? "", /"shared", not private/);
});
