// A stand-in for the `boat` CLI that keeps its sandboxes in $FAKE_BOAT_DIR/state.json and can be backed by containers.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface FakeSandbox {
	id: string;
	/** boat's API names; `archived` is a stopped sandbox. */
	state: string;
	/** "host:port" for each boot, so that a resume moves the sandbox to another port. */
	endpoints: string[];
	boots: number;
	container?: string;
	type?: string;
	name?: string;
	ttlSeconds?: number;
}

export interface FakeState {
	sandboxes: Record<string, FakeSandbox>;
	/** What `new` creates next. */
	next: Pick<FakeSandbox, "id" | "endpoints" | "container">[];
	/** Errors by command name; `new` can also fail after the sandbox exists. */
	fail: Record<string, { code?: string; status?: number; error: string; afterCreate?: boolean }>;
	unauthorized: boolean;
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
	if (state.unauthorized) throw new Refused("invalid or missing API key", "unauthorized", 401);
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
		emit({ event: "ready", ...view(sandbox) });
		return 0;
	}

	const sandbox = find(rest[0]);
	switch (command) {
		case "info":
			process.stdout.write(`${JSON.stringify({ sandbox: view(sandbox) })}\n`);
			return 0;
		case "resume":
			if (sandbox.state === "archived") {
				sandbox.state = "ready";
				sandbox.boots++;
				if (sandbox.container) resumeContainer(sandbox.container);
				writeState(directory, state);
			}
			emit(view(sandbox));
			return 0;
		case "extend":
			sandbox.ttlSeconds = Number(flag("--ttl"));
			writeState(directory, state);
			emit(view(sandbox));
			return 0;
		case "delete":
			if (sandbox.container) spawnSync("docker", ["rm", "-f", sandbox.container], { stdio: "ignore" });
			delete state.sandboxes[sandbox.id];
			writeState(directory, state);
			emit({ id: sandbox.id, operation: { status: "pending" } });
			return 0;
		case "exec": {
			if (sandbox.state !== "ready") throw new Refused("the machine is not running", "machine_not_running", 409);
			const command = rest.slice(rest.indexOf("--") + 1);
			if (command.length < 2 || !sandbox.container) throw new Refused("fake boat runs argv in a container only");
			const result = spawnSync("docker", ["exec", "-u", "user", "-w", "/home/user", sandbox.container, ...command], {
				encoding: "utf8",
			});
			emit({ exitCode: result.status, stdout: result.stdout, stderr: result.stderr, timedOut: false });
			return result.status ?? 1;
		}
		default:
			throw new Refused(`unknown command ${command}`);
	}
}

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
		lastReboot: null,
		org: null,
		visibility: null,
		monitoring: false,
		type: sandbox.type,
		name: sandbox.name,
		ttlSeconds: sandbox.ttlSeconds,
	};
}

if (process.argv[2] === "--fake-boat") {
	try {
		process.exitCode = main(process.argv[3] as string, process.argv.slice(4));
	} catch (error) {
		if (!(error instanceof Refused)) throw error;
		emit({ event: "error", error: error.message, code: error.code, status: error.status });
		process.exitCode = 1;
	}
}
