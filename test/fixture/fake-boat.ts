// A stand-in for the `boat` CLI that keeps its sandboxes in $FAKE_BOAT_DIR/state.json and can be backed by containers.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface FakeSandbox {
	/** Fields that `info` answers differently. */
	info?: { monitoring?: boolean; visibility?: string };
	id: string;
	/** `ready` and `idle` are usable, `stopped` is not. */
	state: string;
	/** "host:port" for each boot, so that a resume moves the sandbox to another port. */
	endpoints: string[];
	boots: number;
	container?: string;
	type?: string;
	name?: string;
	ttlSeconds?: number;
	/** How many `exec` calls fail after the next resume, as on a VM that only just reported ready. */
	execFailuresAfterResume?: number;
	execFailures?: number;
}

export interface FakeState {
	sandboxes: Record<string, FakeSandbox>;
	/** What `new` creates next. */
	next: Pick<FakeSandbox, "id" | "endpoints" | "container" | "info">[];
	/** Errors by command name; `new` can also fail after the sandbox exists. */
	fail: Record<string, { code?: string; status?: number; error: string; afterCreate?: boolean }>;
	unauthorized: boolean;
	/** `delete` answers as usual, but the sandbox stays. */
	ignoreDelete?: boolean;
	/** Keep the container of a deleted sandbox, so that a test can look at its disk. */
	keepContainers?: boolean;
}

export function writeState(directory: string, state: FakeState): void {
	const temporary = path.join(directory, `state.${process.pid}.tmp`);
	writeFileSync(temporary, JSON.stringify(state));
	renameSync(temporary, path.join(directory, "state.json"));
}

export function readState(directory: string): FakeState {
	return JSON.parse(readFileSync(path.join(directory, "state.json"), "utf8")) as FakeState;
}

const emit = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);

class Refused extends Error {
	readonly code: string | undefined;
	readonly status: number | undefined;
	constructor(error: string, code?: string, status?: number) {
		super(error);
		this.code = code;
		this.status = status;
	}
}

function main(directory: string, argv: string[]): number {
	appendFileSync(path.join(directory, "calls.jsonl"), `${JSON.stringify(argv)}\n`);
	const [command = "", ...rest] = argv;
	const state = readState(directory);
	if (state.unauthorized) throw new Refused("not signed in, or your session expired. run `boat login`", "unauthorized", 401);
	const failure = state.fail[command];
	if (failure && !failure.afterCreate) throw new Refused(failure.error, failure.code, failure.status);

	const find = (id: string | undefined) => {
		const found = id === undefined ? undefined : state.sandboxes[id];
		if (!found) throw new Refused("sandbox not found", "not_found", 404);
		return found;
	};
	const flag = (name: string) => rest[rest.indexOf(name) + 1];

	if (command === "new") {
		const next = state.next.shift();
		if (!next) throw new Refused("no machine is ready", "no_ready_machine", 503);
		const sandbox: FakeSandbox = {
			...next,
			state: "ready",
			boots: 0,
			type: flag("--type"),
			name: flag("--name"),
			ttlSeconds: Number(flag("--ttl")),
		};
		state.sandboxes[sandbox.id] = sandbox;
		writeState(directory, state);
		emit({ event: "created", id: sandbox.id, ttlSeconds: sandbox.ttlSeconds, org: null, team: null });
		emit({ event: "state", id: sandbox.id, state: "starting" });
		if (failure) throw new Refused(failure.error, failure.code, failure.status);
		emit({ event: "state", id: sandbox.id, state: "cloning" });
		emit({ event: "ready", id: sandbox.id, ttlSeconds: sandbox.ttlSeconds });
		return 0;
	}

	if (command === "list") {
		emit({ pageInfo: {}, sandboxes: Object.values(state.sandboxes).map(view) });
		return 0;
	}

	const sandbox = find(rest[0]);
	switch (command) {
		case "stop":
			sandbox.state = "stopped";
			if (sandbox.container) execFileSync("docker", ["stop", "-t", "1", sandbox.container], { stdio: "ignore" });
			writeState(directory, state);
			emit({ id: sandbox.id, state: "stopping" });
			return 0;
		case "info":
			emit({ sandbox: view(sandbox) });
			return 0;
		case "resume":
			// The real CLI would add the account's environment to the VM without it.
			if (!rest.includes("--no-env")) throw new Refused("fake boat: resume needs --no-env");
			if (sandbox.state === "stopped") {
				sandbox.state = "ready";
				sandbox.boots++;
				sandbox.execFailures = sandbox.execFailuresAfterResume ?? 0;
				if (sandbox.container) resumeContainer(sandbox.container);
				writeState(directory, state);
			}
			emit({ event: "state", id: sandbox.id, state: "starting" });
			emit({ event: "ready", id: sandbox.id, archiveAfter: archiveAfter(sandbox) });
			return 0;
		case "extend":
			sandbox.ttlSeconds = Number(flag("--ttl"));
			writeState(directory, state);
			emit({ id: sandbox.id, archiveAfter: archiveAfter(sandbox) });
			return 0;
		case "delete":
			if (!state.ignoreDelete) {
				if (sandbox.container && !state.keepContainers) {
					spawnSync("docker", ["rm", "-f", sandbox.container], { stdio: "ignore" });
				}
				delete state.sandboxes[sandbox.id];
				writeState(directory, state);
			}
			emit({ operation: { stage: "removing", status: "pending", targetId: sandbox.id } });
			return 0;
		case "exec": {
			if (sandbox.state !== "ready" && sandbox.state !== "idle") {
				throw new Refused("the machine is not running", "machine_not_running", 409);
			}
			if (sandbox.execFailures) {
				sandbox.execFailures--;
				writeState(directory, state);
				throw new Refused("the machine is not reachable yet", "machine_unreachable", 503);
			}
			const command = rest.slice(rest.indexOf("--") + 1);
			if (command.length < 2 || !sandbox.container) throw new Refused("fake boat runs argv in a container only");
			const result = spawnSync("docker", ["exec", "-u", "user", "-w", "/home/user", sandbox.container, ...command], {
				encoding: "utf8",
			});
			emit({
				cwd: ".",
				exitCode: result.status,
				stderr: result.stderr,
				stderrTruncated: false,
				stdout: result.stdout,
				stdoutTruncated: false,
				success: result.status === 0,
				timedOut: false,
				signal: null,
			});
			return result.status ?? 1;
		}
		default:
			throw new Refused(`unknown command ${command}`);
	}
}

const archiveAfter = (sandbox: FakeSandbox) => new Date(Date.now() + (sandbox.ttlSeconds ?? 7200) * 1000).toISOString();

/** A resumed sandbox runs on a new machine: it has a new host key. */
function resumeContainer(container: string): void {
	execFileSync("docker", ["start", container], { stdio: "ignore" });
	execFileSync(
		"docker",
		["exec", container, "sh", "-c", "rm /etc/ssh/ssh_host_* && ssh-keygen -A && kill -HUP 1"],
		{ stdio: "ignore" },
	);
}

function view(sandbox: FakeSandbox) {
	const endpoint = sandbox.endpoints[sandbox.boots % sandbox.endpoints.length] ?? "";
	return {
		id: sandbox.id,
		state: sandbox.state,
		ip: "203.0.113.7",
		sshEndpoint: endpoint === "" ? null : endpoint,
		monitoring: false,
		noEnv: null,
		network: {},
		type: sandbox.type,
		name: sandbox.name,
		ttlSeconds: sandbox.ttlSeconds,
		archiveAfter: archiveAfter(sandbox),
		...sandbox.info,
	};
}

if (process.argv[2] === "--fake-boat") {
	try {
		process.exitCode = main(process.argv[3] as string, process.argv.slice(4));
	} catch (error) {
		if (!(error instanceof Refused)) throw error;
		// The real CLI reports "not found" without an `event`.
		const event = error.status === 404 ? {} : { event: "error" };
		emit({ ...event, error: error.message, code: error.code, status: error.status });
		process.exitCode = 1;
	}
}
