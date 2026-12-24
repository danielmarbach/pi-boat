import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import { startLease } from "../../src/session.ts";

const MINUTE = 60_000;

describe("the lease", () => {
	test("is extended by the same time every ten minutes until it is stopped, and a failure is reported", async () => {
		mock.timers.enable({ apis: ["setInterval"] });
		try {
			const calls: [string, number][] = [];
			const failures: string[] = [];
			let refuse = false;
			const cli = {
				extend: async (id: string, ttlSeconds: number) => {
					calls.push([id, ttlSeconds]);
					if (refuse) throw new Error("not signed in");
				},
			};
			const stop = startLease(cli, { vmId: "bx_1", leaseMinutes: 120 }, (error) => failures.push(error.message));
			mock.timers.tick(10 * MINUTE - 1);
			assert.equal(calls.length, 0);
			mock.timers.tick(1);
			mock.timers.tick(10 * MINUTE);
			assert.deepEqual(calls, [
				["bx_1", 7200],
				["bx_1", 7200],
			]);
			refuse = true;
			mock.timers.tick(10 * MINUTE);
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(failures, ["not signed in"]);
			stop();
			mock.timers.tick(60 * MINUTE);
			assert.equal(calls.length, 3);
		} finally {
			mock.timers.reset();
		}
	});
});
