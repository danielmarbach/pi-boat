import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { printable } from "./commits.ts";

/** A program to run in the VM, without a shell. */
export interface VmProcess {
	argv: readonly string[];
	stdin?: Uint8Array;
	onStdout: (bytes: Uint8Array) => void;
	onStderr: (bytes: Uint8Array) => void;
	/** Stops the program in the VM and rejects the run. */
	signal: AbortSignal;
}

export interface VmProblem {
	kind: "stopped" | "gone" | "unauthorized";
	message: string;
}

/** What the job client needs from a VM. */
export interface JobVm {
	/** Resolves with the exit code; rejects with `VmConnectionError` when the connection fails. */
	run(process: VmProcess): Promise<number>;
	/** Why the VM can't be used at all, when that is certain. */
	problem(signal: AbortSignal): Promise<VmProblem | undefined>;
	/** The VM's boot id as last seen; jobs sent for another boot are lost, not started. */
	bootId(): string | undefined;
}

export class VmConnectionError extends Error {
	override name = "VmConnectionError";
}

export class VmUnavailableError extends Error {
	override name = "VmUnavailableError";
	readonly problem: VmProblem;
	constructor(problem: VmProblem) {
		super(problem.message);
		this.problem = problem;
	}
}

export class JobLostError extends Error {
	override name = "JobLostError";
}

/** The supervisor ended without saying how the job stands. */
class SupervisorError extends Error {}

export class OutputLimitError extends Error {
	override name = "OutputLimitError";
}

/** Keep what `run` hands over, and abort it once that is more than `limit` bytes: the VM decides how much it sends. */
export async function boundedOutput<T>(
	limit: number,
	signal: AbortSignal,
	run: (signal: AbortSignal, keep: (into: Uint8Array[]) => (bytes: Uint8Array) => void) => Promise<T>,
): Promise<T> {
	const flood = new AbortController();
	const tooMuch = new OutputLimitError(`The VM sent more than ${limit / 1024 / 1024} MB of output`);
	let size = 0;
	const keep = (into: Uint8Array[]) => (bytes: Uint8Array) => {
		size += bytes.length;
		if (size > limit) flood.abort(tooMuch);
		else into.push(bytes);
	};
	const result = await run(AbortSignal.any([signal, flood.signal]), keep);
	if (flood.signal.aborted) throw tooMuch;
	return result;
}

export class CancelUnconfirmedError extends Error {
	override name = "CancelUnconfirmedError";
}

export interface JobRequest {
	command: readonly string[];
	cwd: string;
	timeoutSeconds?: number;
	/** Raw output, each byte exactly once and in order: one streaming decoder is valid across reconnects. */
	onData: (bytes: Buffer) => void;
	/** "reconnecting …" while the VM can't be reached, `undefined` once it answers again. */
	onStatus?: (status: string | undefined) => void;
	signal?: AbortSignal;
}

export interface JobResult {
	jobId: string;
	reason: "exit" | "timeout" | "cancelled";
	/** `null` unless the command exited by itself. */
	exitCode: number | null;
	/** The log reached its cap. */
	truncated: boolean;
	/** The log file in the VM; absent when the job was cancelled before it was sent. */
	logPath: string | undefined;
}

/** What outlives one connection to a VM: the jobs being followed, and the ones whose end the VM has not been told of. */
export interface JobLedger {
	following: Set<string>;
	unacknowledged: Set<string>;
}

export const jobLedger = (): JobLedger => ({ following: new Set(), unacknowledged: new Set() });

/** A job that runs in the VM, or one whose end nobody is known to have read. */
export interface LeftoverJob {
	id: string;
	/** On one line, cut, and safe to show. */
	command: string;
	state: "running" | "ended" | "lost";
	/** How it stands, in words. */
	how: string;
	logPath: string;
	/** This session runs it and hears of its end from the command itself. */
	followed?: true;
}

const SHOWN_CHARS = 500;
const JOB_ID = /^[0-9a-f]{8,64}$/;

/** One entry of the supervisor's list, or `undefined` when it isn't one. */
function parseLeftover(entry: unknown): LeftoverJob | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const { id, command, state, reason, exitCode, why, log } = entry as Record<string, unknown>;
	if (typeof id !== "string" || !JOB_ID.test(id)) return undefined;
	if (typeof log !== "string" || !log.endsWith(`/.pi-boat/jobs/${id}/log`) || /\p{Cc}/u.test(log)) return undefined;
	let how: string;
	if (state === "running") how = "running";
	else if (state === "lost" && why === "restart") how = "lost when the VM restarted";
	else if (state === "lost" && why === "supervisor") how = "lost, its supervisor died";
	else if (state === "ended" && reason === "timeout") how = "ended at its timeout";
	else if (state === "ended" && reason === "killed") how = "was killed";
	else if (state === "ended" && reason === "exit" && Number.isSafeInteger(exitCode)) how = `ended with exit code ${exitCode as number}`;
	else return undefined;
	const line = typeof command === "string" ? command.slice(0, 2 * SHOWN_CHARS).replace(/\s+/g, " ").trim() : "";
	return { id, state, how, command: printable(line.slice(0, SHOWN_CHARS)), logPath: printable(log.slice(0, SHOWN_CHARS)) };
}

export interface JobClientOptions {
	logCapBytes?: number;
	/** How long a cancellation may take before it is reported as unconfirmed. */
	cancelTimeoutMs?: number;
	retryDelayMs?: (attempt: number) => number;
	ledger?: JobLedger;
}

const LOG_CAP_BYTES = 50 * 1024 * 1024;
const LOG_MAX_AGE_SECONDS = 24 * 60 * 60;
const NOT_INSTALLED = 97;
/** The most a program that doesn't run as a job may print. */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
// The supervisor's note that it cut the log comes on top of the cap.
const LOG_SLACK_BYTES = 64 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;

const SUPERVISOR = readFileSync(new URL("../vm/job.py", import.meta.url));
const SUPERVISOR_HASH = createHash("sha256").update(SUPERVISOR).digest("hex");

// -I -S: what a command left in the VM's Python site folders or environment is not loaded into the supervisor.
const RUN_SCRIPT = `f="$HOME/.pi-boat/job-$1.py"; [ -f "$f" ] || exit ${NOT_INSTALLED}; shift; exec python3 -I -S "$f" "$@"`;

// The hash check keeps a transfer cut off by a lost connection from being installed.
const INSTALL_SCRIPT = `import hashlib, os, sys
data = sys.stdin.buffer.read()
if hashlib.sha256(data).hexdigest() != sys.argv[1]:
    sys.exit("incomplete supervisor upload")
directory = os.path.join(os.path.expanduser("~"), ".pi-boat")
os.makedirs(directory, mode=0o700, exist_ok=True)
path = os.path.join(directory, "job-%s.py" % sys.argv[1])
temporary = "%s.%d" % (path, os.getpid())
with open(temporary, "wb") as file:
    file.write(data)
os.replace(temporary, path)
`;

type Control =
	| { boat: "started"; boot: string; log: string }
	| {
			boat: "end";
			reason: "exit" | "timeout" | "killed";
			exitCode: number | null;
			length: number;
			truncated: boolean;
			survivors: boolean;
	  }
	| { boat: "lost"; why: string };

/** A control line, or `undefined` when it isn't one: the VM can send anything. Its strings are safe to show. */
function parseControl(line: string): Control | undefined {
	let data: Record<string, unknown>;
	try {
		data = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	const { boat, boot, log, why, reason, exitCode, length, truncated, survivors } = data;
	if (boat === "started" && typeof boot === "string" && typeof log === "string") return { boat, boot, log: printable(log) };
	if (boat === "lost" && typeof why === "string") return { boat, why: printable(why) };
	if (
		boat === "end" &&
		(reason === "exit" || reason === "timeout" || reason === "killed") &&
		(exitCode === null || Number.isSafeInteger(exitCode)) &&
		Number.isSafeInteger(length) &&
		(length as number) >= 0 &&
		typeof truncated === "boolean" &&
		typeof survivors === "boolean"
	) {
		return { boat, reason, exitCode: exitCode as number | null, length: length as number, truncated, survivors };
	}
	return undefined;
}

export class JobClient {
	readonly #vm: JobVm;
	readonly #options: Required<JobClientOptions>;
	/** `unacknowledged`: finished jobs whose end arrived; the VM keeps a log until it learns that. */
	readonly #ledger: JobLedger;

	constructor(vm: JobVm, options: JobClientOptions = {}) {
		this.#vm = vm;
		this.#options = {
			logCapBytes: LOG_CAP_BYTES,
			cancelTimeoutMs: 15_000,
			retryDelayMs: (attempt) => Math.min(500 * 2 ** attempt, 10_000),
			ledger: jobLedger(),
			...options,
		};
		this.#ledger = this.#options.ledger;
	}

	async run(request: JobRequest): Promise<JobResult> {
		const jobId = randomBytes(12).toString("hex");
		this.#ledger.following.add(jobId);
		try {
			return await this.#run(jobId, request);
		} finally {
			this.#ledger.following.delete(jobId);
		}
	}

	async #run(jobId: string, request: JobRequest): Promise<JobResult> {
		const signal = request.signal ?? new AbortController().signal;
		const bootId = this.#vm.bootId();
		let offset = 0;
		let logPath: string | undefined;
		let attempt = 0;
		let supervisorFailures = 0;
		let reconnecting = false;
		let cancel: AbortSignal | undefined;

		if (signal.aborted) return { jobId, reason: "cancelled", exitCode: null, truncated: false, logPath };

		const connected = () => {
			if (!reconnecting) return;
			reconnecting = false;
			attempt = 0;
			request.onStatus?.(undefined);
		};

		for (;;) {
			if (signal.aborted) cancel ??= AbortSignal.timeout(this.#options.cancelTimeoutMs);
			const action = cancel ? "kill" : logPath === undefined ? "start" : "follow";
			const acknowledged = action === "start" ? [...this.#ledger.unacknowledged] : [];
			const args = [action, jobId, "--offset", String(offset)];
			if (bootId !== undefined) args.push("--boot", bootId);
			if (action === "start") {
				args.push("--cap", String(this.#options.logCapBytes), "--cwd", request.cwd);
				if (request.timeoutSeconds !== undefined && request.timeoutSeconds > 0) args.push("--timeout", String(request.timeoutSeconds));
				if (acknowledged.length > 0) args.push("--ack", acknowledged.join(","));
				args.push("--", ...request.command);
			}

			let end: Extract<Control, { boat: "end" }> | undefined;
			let lost: string | undefined;
			// The VM keeps the log below its cap, unless somebody there replaced the supervisor.
			const flood = new AbortController();
			try {
				await this.#supervisor(
					args,
					AbortSignal.any([cancel ?? signal, flood.signal]),
					(bytes) => {
						if (flood.signal.aborted || offset + bytes.length > this.#options.logCapBytes + LOG_SLACK_BYTES) {
							flood.abort();
							return;
						}
						connected();
						offset += bytes.length;
						request.onData(Buffer.from(bytes));
					},
					(message) => {
						connected();
						if (message.boat === "started") {
							logPath = message.log;
							for (const id of acknowledged) this.#ledger.unacknowledged.delete(id);
						} else if (message.boat === "end") end = message;
						else lost = message.why;
					},
				);
			} catch (error) {
				if (flood.signal.aborted) return this.#stopFlood(jobId, offset);
				if (!cancel && signal.aborted) continue;
				// Somebody in the VM killed what follows the job, perhaps together with the job: ask again how it stands.
				if (error instanceof SupervisorError && logPath !== undefined && supervisorFailures++ < 3) continue;
				if (!(error instanceof VmConnectionError) && !cancel?.aborted) throw error;
				const problem = await this.#problem(cancel ?? signal);
				if (cancel && (problem || cancel.aborted)) throw unconfirmed(problem?.message ?? "the VM can't be reached");
				if (!cancel && problem) throw new VmUnavailableError(problem.kind === "stopped" ? stillRunning(problem) : problem);
				reconnecting = true;
				request.onStatus?.(`reconnecting: ${error instanceof Error ? error.message : String(error)}`);
				await delay(this.#options.retryDelayMs(attempt++), undefined, { signal: cancel ?? signal }).catch(() => {});
				continue;
			}

			if (flood.signal.aborted) return this.#stopFlood(jobId, offset);
			if (lost !== undefined) {
				if (cancel) throw unconfirmed(lost);
				this.#ledger.unacknowledged.add(jobId);
				throw new JobLostError(`The job is lost: ${lost}. It was not started again.`);
			}
			if (!end) throw new Error("The job supervisor ended without a result");
			if (offset < end.length) continue;
			this.#ledger.unacknowledged.add(jobId);
			if (cancel && end.survivors) throw unconfirmed("some processes could not be killed");
			const reason = cancel || end.reason === "killed" ? "cancelled" : end.reason;
			return {
				jobId,
				reason,
				exitCode: reason === "exit" ? end.exitCode : null,
				truncated: end.truncated,
				logPath,
			};
		}
	}

	async #stopFlood(jobId: string, offset: number): Promise<never> {
		const signal = AbortSignal.timeout(this.#options.cancelTimeoutMs);
		await this.#supervisor(["kill", jobId, "--offset", String(offset)], signal, () => {}, () => {}).catch(() => {});
		throw new OutputLimitError(
			"The VM sent more output than the log may hold. pi-boat stopped following the command and asked the VM to kill it.",
		);
	}

	/** The commands of the jobs that are still running. */
	async running(signal: AbortSignal = AbortSignal.timeout(30_000)): Promise<string[]> {
		const output: Uint8Array[] = [];
		await boundedOutput(MAX_OUTPUT_BYTES, signal, (bounded, keep) => this.#supervisor(["running"], bounded, keep(output), () => {}));
		const commands: unknown = JSON.parse(Buffer.concat(output).toString("utf8"));
		if (!Array.isArray(commands) || !commands.every((command) => typeof command === "string")) {
			throw new Error("The job supervisor listed no jobs");
		}
		return commands;
	}

	/** What runs in the VM, and what ended or was lost there without its end having been read by anyone. */
	async leftovers(signal: AbortSignal = AbortSignal.timeout(30_000)): Promise<LeftoverJob[]> {
		const followed = new Set(this.#ledger.following);
		const acknowledged = [...this.#ledger.unacknowledged];
		const args = ["leftovers", ...(acknowledged.length > 0 ? ["--ack", acknowledged.join(",")] : [])];
		const output: Uint8Array[] = [];
		await boundedOutput(MAX_OUTPUT_BYTES, signal, (bounded, keep) => this.#supervisor(args, bounded, keep(output), () => {}));
		const listed: unknown = JSON.parse(Buffer.concat(output).toString("utf8"));
		if (!Array.isArray(listed)) throw new Error("The job supervisor listed no jobs");
		for (const id of this.#ledger.following) followed.add(id);
		for (const id of acknowledged) this.#ledger.unacknowledged.delete(id);
		return listed.flatMap((entry) => {
			const job = parseLeftover(entry);
			if (!job) return [];
			// Its end arrived while the VM was asked.
			if (this.#ledger.unacknowledged.has(job.id)) return [];
			if (!followed.has(job.id)) return [job];
			return job.state === "lost" ? [] : [{ ...job, state: "running" as const, how: "running", followed: true as const }];
		});
	}

	/** Tell the VM that the ends of these jobs were read, so that they are not listed again. */
	async acknowledge(ids: readonly string[]): Promise<void> {
		for (const id of ids) this.#ledger.unacknowledged.add(id);
		await this.gc();
	}

	/** Remove logs in the VM that were read long enough ago. */
	async gc(options: { maxAgeSeconds?: number; signal?: AbortSignal } = {}): Promise<void> {
		const acknowledged = [...this.#ledger.unacknowledged];
		const args = ["gc", "--max-age", String(options.maxAgeSeconds ?? LOG_MAX_AGE_SECONDS)];
		if (acknowledged.length > 0) args.push("--ack", acknowledged.join(","));
		await this.#supervisor(args, options.signal ?? AbortSignal.timeout(30_000), () => {}, () => {});
		for (const id of acknowledged) this.#ledger.unacknowledged.delete(id);
	}

	async #problem(signal: AbortSignal): Promise<VmProblem | undefined> {
		// Not being able to ask is the same as not knowing: keep trying.
		return this.#vm.problem(signal).catch(() => undefined);
	}

	/** Run the supervisor, uploading it first when this VM doesn't have this version. */
	async #supervisor(
		args: readonly string[],
		signal: AbortSignal,
		onStdout: (bytes: Uint8Array) => void,
		onControl: (message: Control) => void,
	): Promise<void> {
		for (let installed = false; ; installed = true) {
			let pending = "";
			let diagnostics = "";
			const decoder = new TextDecoder();
			const code = await this.#vm.run({
				argv: ["sh", "-c", RUN_SCRIPT, "sh", SUPERVISOR_HASH, ...args],
				signal,
				onStdout,
				onStderr: (bytes) => {
					const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
					pending = (lines.pop() ?? "").slice(-MAX_STDERR_CHARS);
					// Nothing may throw here: pi-env calls this from the connection's data handler.
					for (const line of lines) {
						const message = line.startsWith('{"boat": ') ? parseControl(line) : undefined;
						if (message) onControl(message);
						else diagnostics = `${diagnostics}${line}\n`.slice(-4000);
					}
				},
			});
			if (code === 0) return;
			if (code !== NOT_INSTALLED || installed) {
				throw new SupervisorError(`The job supervisor failed with exit code ${code}: ${(diagnostics + pending).trim()}`);
			}
			await this.#install(signal);
		}
	}

	async #install(signal: AbortSignal): Promise<void> {
		let diagnostics = "";
		const code = await this.#vm.run({
			argv: ["python3", "-I", "-S", "-c", INSTALL_SCRIPT, SUPERVISOR_HASH],
			stdin: SUPERVISOR,
			signal,
			onStdout: () => {},
			onStderr: (bytes) => {
				diagnostics = (diagnostics + Buffer.from(bytes).toString("utf8")).slice(-4000);
			},
		});
		if (code !== 0) throw new Error(`Cannot install the job supervisor in the VM: ${diagnostics.trim()}`);
	}
}

/** boat can report a VM as stopped while the command still runs in it. */
const stillRunning = (problem: VmProblem): VmProblem => ({
	...problem,
	message: `${problem.message}, as boat reports it. The command may still be running there: don't rely on its work. Run /boat retry.`,
});

function unconfirmed(why: string): CancelUnconfirmedError {
	return new CancelUnconfirmedError(`Cancellation is unconfirmed, the command may still be running: ${why}`);
}
