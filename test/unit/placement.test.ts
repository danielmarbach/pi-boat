import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { decidePlacement, measureRoundTrip, median } from "../../src/placement.ts";

test("replaces only a new VM that is too far away, at most three times", () => {
	const far = { roundTripMs: 61, maxRoundTripMs: 60, isNew: true, replacements: 0 };
	assert.equal(decidePlacement({ ...far, roundTripMs: 60 }), "use");
	assert.equal(decidePlacement(far), "replace");
	assert.equal(decidePlacement({ ...far, replacements: 2 }), "replace");
	assert.equal(decidePlacement({ ...far, replacements: 3 }), "warn");
	assert.equal(decidePlacement({ ...far, isNew: false }), "warn");
});

test("takes the median of the samples", () => {
	assert.equal(median([90, 10, 30]), 30);
	assert.equal(median([40, 10, 30, 20]), 25);
	assert.throws(() => median([]), /No samples/);
});

test("measures handshakes with a listening port and fails on a closed one", async () => {
	let connections = 0;
	const third = Promise.withResolvers<void>();
	const server = createServer((socket) => {
		if (++connections === 3) third.resolve();
		socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const endpoint = { host: "127.0.0.1", port: (server.address() as { port: number }).port };
	const time = await measureRoundTrip(endpoint, { samples: 3 });
	assert.ok(time >= 0 && time < 1000);
	await third.promise;
	await new Promise((resolve) => server.close(resolve));
	assert.equal(connections, 3);
	await assert.rejects(measureRoundTrip(endpoint), /ECONNREFUSED/);
	await assert.rejects(measureRoundTrip(endpoint, { signal: AbortSignal.abort() }), { name: "AbortError" });
});
