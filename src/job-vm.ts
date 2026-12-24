import { type Connection, isConnectionLost, openProcess, RemoteError, type RemoteProcess } from "@earendil-works/pi-env";
import { VmConnectionError, type VmProcess } from "./jobs.ts";

/** `JobVm.run` over a pi-env connection, which reconnects by itself on the next request. */
export async function runOverPiEnv(connection: Connection, program: VmProcess): Promise<number> {
	const { signal } = program;
	signal.throwIfAborted();
	const aborted = Promise.withResolvers<never>();
	let running: RemoteProcess | undefined;
	const onAbort = () => {
		running?.close();
		aborted.reject(signal.reason);
	};
	signal.addEventListener("abort", onAbort, { once: true });
	// Output that arrives after this run settled belongs to nobody: a later run reads it again by offset.
	let settled = false;
	try {
		const opening = openProcess(connection, {
			cwd: "/",
			argv: program.argv,
			onStdout: (bytes) => {
				if (!settled) program.onStdout(bytes);
			},
			onStderr: (bytes) => {
				if (!settled) program.onStderr(bytes);
			},
		});
		// Opening can't be cancelled, so a program that starts after the abort is closed here.
		opening.then(
			(opened) => {
				if (signal.aborted) opened.close();
			},
			() => {},
		);
		running = await Promise.race([opening, aborted.promise]);
		if (program.stdin) running.write(program.stdin);
		running.closeStdin();
		return await Promise.race([running.exited, aborted.promise]);
	} catch (error) {
		if (!signal.aborted && (isConnectionLost(error) || (error instanceof RemoteError && error.code === "spawn_error"))) {
			throw new VmConnectionError(error instanceof Error ? error.message : String(error), { cause: error });
		}
		throw error;
	} finally {
		settled = true;
		signal.removeEventListener("abort", onAbort);
	}
}
