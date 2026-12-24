import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { MachineType } from "./config.ts";
import type { VmProblem } from "./jobs.ts";

export interface BoatFailure {
	code?: string | undefined;
	status?: number | undefined;
	/** The VM concerned, also when it was created and then failed. */
	sandboxId?: string | undefined;
}

export class BoatError extends Error {
	override name = "BoatError";
	readonly code: string | undefined;
	readonly status: number | undefined;
	readonly sandboxId: string | undefined;
	constructor(message: string, failure: BoatFailure = {}) {
		super(failure.sandboxId ? `${message} (VM ${failure.sandboxId})` : message);
		this.code = failure.code;
		this.status = failure.status;
		this.sandboxId = failure.sandboxId;
	}
}

export class BoatStoppedError extends BoatError {
	override name = "BoatStoppedError";
}
export class BoatGoneError extends BoatError {
	override name = "BoatGoneError";
}
export class BoatUnauthorizedError extends BoatError {
	override name = "BoatUnauthorizedError";
}
export class BoatPlanError extends BoatError {
	override name = "BoatPlanError";
}
export class BoatLimitError extends BoatError {
	override name = "BoatLimitError";
}

const PLAN_CODES = new Set([
	"billing_required",
	"plan_required",
	"machine_class_plan_required",
	"trial_machine_class_not_allowed",
	"trial_saved_snapshots_not_allowed",
]);
const LIMIT_CODES = new Set([
	"limit_reached",
	"member_limit_reached",
	"rate_limited",
	"trial_compute_limit_reached",
	"team_member_cap_reached",
]);

export function boatError(message: string, failure: BoatFailure): BoatError {
	const { code = "", status } = failure;
	const Type =
		status === 401 || code === "unauthorized"
			? BoatUnauthorizedError
			: LIMIT_CODES.has(code) || status === 429
				? BoatLimitError
				: PLAN_CODES.has(code) || status === 402
					? BoatPlanError
					: status === 404 || code === "not_found" || code === "sandbox_not_found"
						? BoatGoneError
						: code === "machine_not_running"
							? BoatStoppedError
							: BoatError;
	return new Type(message, failure);
}

export interface Sandbox {
	id: string;
	state: string;
	ip: string | undefined;
	sshEndpoint: string | undefined;
	/** When the VM's kernel last restarted. */
	lastReboot: string | undefined;
	org: string | undefined;
	visibility: string | undefined;
	monitoring: boolean | undefined;
}

/** Why no code goes into this VM: pi-boat asks for one without monitoring, billed personally, and boat has to agree. */
export function uploadRefusal({ monitoring, visibility }: Pick<Sandbox, "monitoring" | "visibility">): string | undefined {
	if (monitoring !== false) return "boat does not say that its monitoring is off";
	if (visibility !== undefined && visibility !== "private") return `its visibility is ${JSON.stringify(visibility)}, not private`;
	return undefined;
}

export interface ExecResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export interface NewSandbox {
	name: string;
	type: MachineType;
	ttlSeconds: number;
}

export interface CallOptions {
	signal?: AbortSignal | undefined;
}

const SANDBOX_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

type Json = Record<string, unknown>;

export class BoatCli {
	readonly #command: string;
	readonly #env: NodeJS.ProcessEnv | undefined;

	constructor(options: { command?: string; env?: NodeJS.ProcessEnv } = {}) {
		this.#command = options.command ?? "boat";
		this.#env = options.env;
	}

	/** Create a VM; `onId` is called as soon as it exists, so that it is never lost, even if creation then fails. */
	async create(options: NewSandbox, onId: (id: string) => void, call: CallOptions = {}): Promise<string> {
		let id: string | undefined;
		let ready = false;
		await this.#call(
			[
				"new",
				"--type",
				options.type,
				"--ttl",
				String(options.ttlSeconds),
				"--personal",
				"--no-env",
				"--no-monitoring",
				"--name",
				options.name,
				"--json",
			],
			call,
			(event) => {
				if (id === undefined && typeof event.id === "string" && SANDBOX_ID.test(event.id)) {
					id = event.id;
					onId(id);
				}
				if (event.event === "ready") ready = true;
			},
			() => id,
		);
		if (!ready || id === undefined) throw new BoatError("boat new ended before the VM was ready", { sandboxId: id });
		return id;
	}

	async info(id: string, call: CallOptions = {}): Promise<Sandbox> {
		const reply = await this.#object(["info", checked(id), "--json"], id, call);
		return sandbox((reply.sandbox ?? reply) as Json);
	}

	async resume(id: string, call: CallOptions = {}): Promise<void> {
		await this.#object(["resume", checked(id), "--no-env", "--json"], id, call);
	}

	/** Set the time until auto-stop, counted from now. */
	async extend(id: string, ttlSeconds: number, call: CallOptions = {}): Promise<void> {
		await this.#object(["extend", checked(id), "--ttl", String(ttlSeconds), "--json"], id, call);
	}

	async delete(id: string, call: CallOptions = {}): Promise<void> {
		await this.#object(["delete", checked(id), "--yes", "--json"], id, call);
	}

	/** Run argv in the VM through boat's authenticated API. */
	async exec(id: string, argv: readonly [string, string, ...string[]], call: CallOptions = {}): Promise<ExecResult> {
		// boat treats a single argument as a shell command line, so at least two are required.
		const reply = await this.#object(["exec", checked(id), "--json", "--", ...argv], id, call);
		if (typeof reply.exitCode !== "number") throw new BoatError("boat exec returned no exit code", { sandboxId: id });
		return { exitCode: reply.exitCode, stdout: String(reply.stdout ?? ""), stderr: String(reply.stderr ?? "") };
	}

	async #object(args: string[], id: string, call: CallOptions): Promise<Json> {
		let last: Json = {};
		await this.#call(args, call, (event) => (last = event), () => id);
		return last;
	}

	/** Run boat, handing over each JSON line; an error line or a non-zero exit rejects. */
	async #call(args: string[], call: CallOptions, onJson: (value: Json) => void, sandboxId: () => string | undefined) {
		const child = spawn(this.#command, args, {
			env: this.#env,
			stdio: ["ignore", "pipe", "pipe"],
			signal: call.signal,
		});
		let failure: Json | undefined;
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-4000);
		});
		const closed = new Promise<number | null>((resolve, reject) => {
			child.on("error", reject);
			child.on("close", resolve);
		});
		createInterface({ input: child.stdout }).on("line", (line) => {
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				return;
			}
			if (typeof value !== "object" || value === null) return;
			if (isFailure(value as Json)) failure = value as Json;
			else onJson(value as Json);
		});
		const name = `boat ${args[0]}`;
		let code: number | null;
		try {
			code = await closed;
		} catch (error) {
			if (call.signal?.aborted) throw error;
			throw new BoatError(`${name} could not be run: ${(error as Error).message}`, { sandboxId: sandboxId() });
		}
		if (failure) {
			throw boatError(`${name}: ${String(failure.error)}${failure.hint ? ` (${String(failure.hint)})` : ""}`, {
				code: typeof failure.code === "string" ? failure.code : undefined,
				status: typeof failure.status === "number" ? failure.status : undefined,
				sandboxId: sandboxId(),
			});
		}
		if (code !== 0) {
			throw new BoatError(`${name} failed with exit code ${code}: ${stderr.trim()}`, { sandboxId: sandboxId() });
		}
	}
}

// Some failures, such as "not found", come without `event: "error"`.
function isFailure(value: Json): boolean {
	return value.event === "error" || (typeof value.error === "string" && (value.code !== undefined || value.status !== undefined));
}

function checked(id: string): string {
	if (!SANDBOX_ID.test(id)) throw new BoatError(`Not a VM id: ${JSON.stringify(id)}`);
	return id;
}

function sandbox(data: Json): Sandbox {
	const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
	const id = text(data.id);
	const state = text(data.state);
	if (!id || !state) throw new BoatError("boat returned a VM without an id and state");
	return {
		id,
		state,
		ip: text(data.ip),
		sshEndpoint: text(data.sshEndpoint),
		lastReboot: data.lastReboot ? JSON.stringify(data.lastReboot) : undefined,
		org: data.org ? JSON.stringify(data.org) : undefined,
		visibility: text(data.visibility),
		monitoring: typeof data.monitoring === "boolean" ? data.monitoring : undefined,
	};
}

// boat's API says "archived" where its CLI says "stopped".
const STOPPED_STATES = new Set(["archiving", "archived", "stopping", "stopped"]);

/** Why VM `id` can't be used, when `boat info` says so for certain. */
export async function vmProblem(cli: BoatCli, id: string, signal?: AbortSignal): Promise<VmProblem | undefined> {
	try {
		const { state } = await cli.info(id, { signal });
		if (STOPPED_STATES.has(state)) return { kind: "stopped", message: `VM ${id} is stopped` };
		if (state === "error") return { kind: "gone", message: `VM ${id} is in the error state` };
		return undefined;
	} catch (error) {
		if (error instanceof BoatGoneError) return { kind: "gone", message: error.message };
		if (error instanceof BoatUnauthorizedError) return { kind: "unauthorized", message: error.message };
		if (error instanceof BoatStoppedError) return { kind: "stopped", message: error.message };
		throw error;
	}
}
