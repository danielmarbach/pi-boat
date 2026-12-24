import { connect } from "node:net";
import type { Endpoint } from "./ssh.ts";

export const MAX_REPLACEMENTS = 3;

export type Placement = "use" | "replace" | "warn";

/** A new VM that is too far away is replaced a few times; a VM that may hold work never is. */
export function decidePlacement(measured: {
	roundTripMs: number;
	maxRoundTripMs: number;
	isNew: boolean;
	replacements: number;
}): Placement {
	if (measured.roundTripMs <= measured.maxRoundTripMs) return "use";
	return measured.isNew && measured.replacements < MAX_REPLACEMENTS ? "replace" : "warn";
}

/** The median time of a few TCP handshakes with the endpoint. */
export async function measureRoundTrip(
	endpoint: Endpoint,
	options: { samples?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number> {
	const { samples = 5, timeoutMs = 5000, signal } = options;
	const times: number[] = [];
	for (let sample = 0; sample < samples; sample++) {
		times.push(await handshake(endpoint, timeoutMs, signal));
	}
	return median(times);
}

export function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	const upper = sorted[middle];
	if (upper === undefined) throw new Error("No samples");
	return sorted.length % 2 ? upper : (upper + (sorted[middle - 1] as number)) / 2;
}

function handshake(endpoint: Endpoint, timeoutMs: number, signal: AbortSignal | undefined): Promise<number> {
	return new Promise((resolve, reject) => {
		signal?.throwIfAborted();
		const started = performance.now();
		const socket = connect({ host: endpoint.host, port: endpoint.port });
		const finish = (error?: Error) => {
			const elapsed = performance.now() - started;
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			socket.destroy();
			if (error) reject(error);
			else resolve(elapsed);
		};
		const abort = () => finish(signal?.reason as Error);
		const timer = setTimeout(
			() => finish(new Error(`No TCP answer from ${endpoint.host}:${endpoint.port} in ${timeoutMs} ms`)),
			timeoutMs,
		);
		signal?.addEventListener("abort", abort, { once: true });
		socket.once("connect", () => finish());
		socket.once("error", (error) => finish(error));
	});
}
