import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type FakeState, readState, writeState } from "./fake-boat.ts";

const FAKE = fileURLToPath(new URL("./fake-boat.ts", import.meta.url));

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export interface FakeBoat {
	/** Path of the executable named `boat`; its folder can go on PATH. */
	command: string;
	state: () => FakeState;
	update: (change: (state: FakeState) => void) => void;
	/** The argument lists boat was called with. */
	calls: () => string[][];
}

export function installFakeBoat(directory: string, initial: Partial<FakeState> = {}): FakeBoat {
	const bin = path.join(directory, "bin");
	mkdirSync(bin, { recursive: true });
	writeState(directory, { sandboxes: {}, next: [], fail: {}, unauthorized: false, ...initial });
	const command = path.join(bin, "boat");
	writeFileSync(command, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FAKE)} --fake-boat ${quote(directory)} "$@"\n`);
	chmodSync(command, 0o755);
	return {
		command,
		state: () => readState(directory),
		update: (change) => {
			const state = readState(directory);
			change(state);
			writeState(directory, state);
		},
		calls: () =>
			readFileSync(path.join(directory, "calls.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as string[]),
	};
}
