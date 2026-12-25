import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url));

export interface ToolRun {
	toolName: string;
	text: string;
	isError: boolean;
	details: Record<string, unknown> | undefined;
	nested: boolean;
}

type Json = Record<string, unknown>;

export interface PiOptions {
	args?: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
}

/** A real pi in RPC mode, driven by the test. */
export class PiRpc {
	/** Dialogs and notifications pi asked the client to show. */
	readonly ui: Json[] = [];
	/** The answer to every confirmation, and to every choice between a safe first option and going ahead. */
	confirm = true;
	/** The answers to the next selections, in order; a selection without one is cancelled, as is every editor. */
	readonly selections: string[] = [];
	/** Runs while a dialog is open, before it is answered. */
	onDialog: (request: Json) => void = () => {};
	stderr = "";
	readonly events: Json[] = [];
	readonly #child: ChildProcessWithoutNullStreams;
	readonly #exited: Promise<number | null>;
	readonly #listeners = new Set<() => void>();
	#buffer = "";
	#nextId = 0;

	constructor({ args = [], cwd, env }: PiOptions) {
		this.#child = spawn(process.execPath, [CLI, "--mode", "rpc", "--provider", "faux", "--model", "faux/scripted", ...args], {
			cwd,
			env,
		});
		this.#exited = new Promise((resolve) => this.#child.on("close", resolve));
		this.#child.on("close", () => this.#changed());
		// pi can exit while something is still written to it; its exit code says what happened.
		this.#child.stdin.on("error", () => {});
		this.#child.stderr.on("data", (chunk: Buffer) => {
			this.stderr += chunk.toString("utf8");
		});
		this.#child.stdout.on("data", (chunk: Buffer) => {
			this.#buffer += chunk.toString("utf8");
			const lines = this.#buffer.split("\n");
			this.#buffer = lines.pop() ?? "";
			for (const line of lines) this.#receive(line);
		});
	}

	#receive(line: string): void {
		let message: Json;
		try {
			message = JSON.parse(line) as Json;
		} catch {
			return;
		}
		if (message.type === "extension_ui_request") {
			this.ui.push(message);
			this.onDialog(message);
			const answer = (value: Json) => this.#write({ type: "extension_ui_response", id: message.id, ...value });
			if (message.method === "confirm") answer({ confirmed: this.confirm });
			if (message.method === "select") {
				const [safe, ahead, ...more] = message.options as string[];
				const yesNo = (safe === "Cancel" || safe === "Keep the VM") && more.length === 0;
				const value = this.selections.shift() ?? (yesNo ? (this.confirm ? ahead : safe) : undefined);
				answer(value === undefined ? { cancelled: true } : { value });
			}
			if (message.method === "editor") answer({ cancelled: true });
		}
		this.events.push(message);
		this.#changed();
	}

	#changed(): void {
		for (const listener of this.#listeners) listener();
	}

	#write(value: Json): void {
		this.#child.stdin.write(`${JSON.stringify(value)}\n`);
	}

	/** The first event from `from` on that matches. */
	async waitFor(match: (event: Json) => boolean, from = 0, timeoutMs = 120_000): Promise<Json> {
		let timer: NodeJS.Timeout | undefined;
		let listener = () => {};
		try {
			return await new Promise<Json>((resolve, reject) => {
				listener = () => {
					const found = this.events.slice(from).find(match);
					if (found) resolve(found);
					else if (this.#child.exitCode !== null) reject(new Error(`pi exited with ${this.#child.exitCode}: ${this.stderr}`));
				};
				timer = setTimeout(
					() => reject(new Error(`pi did not answer: ${this.stderr}\n${JSON.stringify(this.events.slice(-5)).slice(0, 3000)}`)),
					timeoutMs,
				);
				this.#listeners.add(listener);
				listener();
			});
		} finally {
			clearTimeout(timer);
			this.#listeners.delete(listener);
		}
	}

	async send(command: Json): Promise<Json> {
		const id = `req-${++this.#nextId}`;
		const from = this.events.length;
		this.#write({ id, ...command });
		const response = await this.waitFor((event) => event.type === "response" && event.id === id, from);
		if (!response.success) throw new Error(`${String(command.type)}: ${String(response.error)}`);
		return (response.data ?? {}) as Json;
	}

	/** Send a prompt and wait until pi has nothing left to do. */
	async prompt(message: string): Promise<ToolRun[]> {
		const from = this.events.length;
		const { disposition } = await this.send({ type: "prompt", message });
		if (disposition !== "handled") await this.waitFor((event) => event.type === "agent_settled", from);
		return this.events
			.slice(from)
			.filter((event) => event.type === "tool_execution_end")
			.map((event) => {
				const result = event.result as { content?: { text?: string }[]; details?: Record<string, unknown> };
				return {
					toolName: event.toolName as string,
					text: (result.content ?? []).map((part) => part.text ?? "").join(""),
					isError: event.isError === true,
					details: result.details,
					nested: event.parentToolCallId !== undefined,
				};
			});
	}

	/** Let the scripted model make these tool calls. */
	run(...calls: [string, object][]): Promise<ToolRun[]> {
		return this.prompt(`go <script>${JSON.stringify(calls)}</script>`);
	}

	async bash(command: string, excludeFromContext = false): Promise<{ output: string; exitCode: number }> {
		const data = await this.send({ type: "bash", command, excludeFromContext });
		return { output: data.output as string, exitCode: data.exitCode as number };
	}

	/** As `kill -9`: nothing of pi gets to shut down. */
	async kill(): Promise<void> {
		this.#child.kill("SIGKILL");
		await this.#exited;
	}

	/** Close stdin, which makes pi shut its session down, and wait for it to exit. */
	async close(): Promise<number | null> {
		this.#child.stdin.end();
		const timer = setTimeout(() => this.#child.kill("SIGKILL"), 60_000);
		const code = await this.#exited;
		clearTimeout(timer);
		return code;
	}
}

/** `pi -p`, to its end. */
export function printPi({ args = [], cwd, env }: PiOptions): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [CLI, "--provider", "faux", "--model", "faux/scripted", ...args], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 180_000,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}
