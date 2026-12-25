import { readFileSync } from "node:fs";
import { type Connection, isConnectionLost, RemoteError, sshConnection } from "@earendil-works/pi-env";
import { type BoatCli, vmProblem } from "./boat-cli.ts";
import { runOverPiEnv } from "./job-vm.ts";
import { boundedOutput, JobClient, type JobLedger, jobLedger, MAX_OUTPUT_BYTES } from "./jobs.ts";
import { type Endpoint, piEnvTarget } from "./ssh.ts";

/** pi-env's frame-friendly size for one read or write. */
const CHUNK = 512 * 1024;

const SEARCH = readFileSync(new URL("../vm/search.py", import.meta.url), "utf8");

// Per VM, so that a reconnect doesn't forget which commands this process followed to their end.
const LEDGERS = new Map<string, JobLedger>();

export interface VmAddress {
	vmId: string;
	endpoint: Endpoint;
	identityFile: string;
	knownHostsFile: string;
	bootId: string;
}

export interface RunResult {
	exitCode: number;
	stdout: Buffer;
	stderr: string;
}

export interface VmFile {
	size: number;
	read(offset: number, length: number): Promise<Buffer>;
	close(): void;
}

/** The connection to one VM as it was last seen; after a resume it has to be replaced. */
export class VmLink {
	readonly vmId: string;
	readonly bootId: string;
	readonly connection: Connection;
	readonly jobs: JobClient;
	readonly #cli: BoatCli;

	constructor(cli: BoatCli, address: VmAddress) {
		this.#cli = cli;
		this.vmId = address.vmId;
		this.bootId = address.bootId;
		this.connection = sshConnection(
			piEnvTarget({
				endpoint: address.endpoint,
				identityFile: address.identityFile,
				knownHostsFile: address.knownHostsFile,
				hostKeyAlias: address.vmId,
			}),
		).connection;
		const ledger = LEDGERS.get(address.vmId) ?? jobLedger();
		LEDGERS.set(address.vmId, ledger);
		this.jobs = new JobClient(
			{
				run: (program) => runOverPiEnv(this.connection, program),
				problem: (signal) => vmProblem(cli, address.vmId, signal),
				bootId: () => address.bootId,
			},
			{ ledger },
		);
	}

	/** The VM user's home folder. */
	async home(signal?: AbortSignal): Promise<string> {
		return (await this.#explained(() => this.connection.info(signal), signal)).home;
	}

	/** Run a program in the VM and collect its output. Not for commands that must survive a lost connection. */
	async run(argv: readonly string[], options: { stdin?: Uint8Array; signal?: AbortSignal | undefined } = {}): Promise<RunResult> {
		const stdout: Uint8Array[] = [];
		const stderr: Uint8Array[] = [];
		const signal = options.signal ?? new AbortController().signal;
		const exitCode = await this.#explained(
			() =>
				boundedOutput(MAX_OUTPUT_BYTES, signal, (bounded, keep) =>
					runOverPiEnv(this.connection, {
						argv,
						...(options.stdin ? { stdin: options.stdin } : {}),
						signal: bounded,
						onStdout: keep(stdout),
						onStderr: keep(stderr),
					}),
				),
			signal,
		);
		return { exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8") };
	}

	/** Run a fixed bash script with positional parameters; a non-zero exit throws with what it printed. */
	async script(script: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
		const result = await this.run(["bash", "-c", script, "bash", ...args], { signal });
		if (result.exitCode !== 0) {
			throw new VmScriptError(result.exitCode, result.stderr.trim() || result.stdout.toString("utf8").trim());
		}
		return result.stdout.toString("utf8");
	}

	async search<T>(operation: "ls" | "find" | "grep", args: object, signal?: AbortSignal): Promise<T> {
		const result = await this.run(["python3", "-I", "-S", "-c", SEARCH, operation, JSON.stringify(args)], { signal });
		if (result.exitCode !== 0) throw new Error(`${operation} failed in the VM: ${result.stderr.trim()}`);
		return JSON.parse(result.stdout.toString("utf8")) as T;
	}

	/** Open a regular file for reading; errors carry Node's codes, such as `ENOENT`. */
	async openFile(path: string, signal?: AbortSignal): Promise<VmFile> {
		const reply = await this.#explained(() => this.connection.request("open", { path }, signal ? { signal } : {}), signal, true);
		const { handle, info } = reply.json as { handle: number; info: { size: number } };
		const session = reply.session;
		return {
			size: info.size,
			read: async (offset, length) => {
				const chunk = await this.#explained(
					() => this.connection.request("pread", { handle, offset, length: Math.min(length, CHUNK) }, { session }),
					signal,
				);
				return Buffer.from(chunk.payload);
			},
			close: () => {
				// Nothing waits for it: a lost connection closes the file anyway.
				this.connection.request("close", { handle }, { session }).catch(() => {});
			},
		};
	}

	/** Create or replace a file, creating missing folders. */
	async writeFile(path: string, content: Uint8Array, signal?: AbortSignal): Promise<void> {
		await this.#explained(async () => {
			signal?.throwIfAborted();
			const keep = content.length > CHUNK;
			const reply = await this.connection.request(
				"write",
				{ path, append: false, keep },
				{ payload: content.subarray(0, CHUNK) },
			);
			if (!keep) return;
			const { handle } = reply.json as { handle: number };
			const session = reply.session;
			try {
				for (let offset = CHUNK; offset < content.length; offset += CHUNK) {
					signal?.throwIfAborted();
					await this.connection.request("writeChunk", { handle }, { session, payload: content.subarray(offset, offset + CHUNK) });
				}
			} finally {
				await this.connection.request("close", { handle }, { session }).catch(() => {});
			}
		}, signal);
	}

	async close(): Promise<void> {
		await this.connection.close();
	}

	/** Turn a lost connection into a message that says why, when boat knows. */
	async #explained<T>(operation: () => Promise<T>, signal: AbortSignal | undefined, retry = false): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await operation();
			} catch (error) {
				const lost = isConnectionLost(error) || (error instanceof RemoteError && error.code === "spawn_error");
				const vmLost = lost || (error as Error).name === "VmConnectionError";
				if (!vmLost || signal?.aborted) throw error;
				const problem = await vmProblem(this.#cli, this.vmId, signal).catch(() => undefined);
				if (problem) throw new Error(`${problem.message}. Run /boat retry.`, { cause: error });
				// Reading again is harmless; anything that changes the VM is never repeated.
				if (retry && attempt === 0) continue;
				throw new Error(`Lost the connection to the VM: ${(error as Error).message}`, { cause: error });
			}
		}
	}
}

export class VmScriptError extends Error {
	override name = "VmScriptError";
	readonly exitCode: number;
	constructor(exitCode: number, output: string) {
		super(`The VM script failed with exit code ${exitCode}: ${output}`);
		this.exitCode = exitCode;
	}
}
