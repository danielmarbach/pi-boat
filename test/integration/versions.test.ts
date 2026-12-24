import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { test } from "node:test";
import { VmFixture } from "../fixture/job-fixture.ts";

// A test started from within pi inherits this, and pi would report the version of that installation.
delete process.env.PI_PACKAGE_DIR;
const { VERSION } = await import("@earendil-works/pi-coding-agent");

const manifest = (file: string | URL) =>
	JSON.parse(readFileSync(file, "utf8")) as {
		version: string;
		dependencies: Record<string, string>;
		devDependencies: Record<string, string>;
	};

const pinned = manifest(new URL("../../package.json", import.meta.url));

// The compatibility workflow sets these to the versions it installed over the pinned ones.
const expected = {
	pi: process.env.PI_BOAT_EXPECT_PI ?? pinned.devDependencies["@earendil-works/pi-coding-agent"],
	piEnv: process.env.PI_BOAT_EXPECT_PI_ENV ?? pinned.dependencies["@earendil-works/pi-env"],
};

test("the expected pi, pi-env and pi-env daemon are the ones loaded", async (t) => {
	// Resolved as the source that imports it resolves it.
	const piEnv = findPackageJSON("@earendil-works/pi-env", new URL("../../src/job-vm.ts", import.meta.url));
	assert.equal(VERSION, expected.pi);
	assert.equal(manifest(piEnv as string).version, expected.piEnv);

	const vm = await VmFixture.start();
	t.after(() => vm.close());
	const daemon = await vm.connection.info();
	assert.equal(daemon.version, expected.piEnv);
	t.diagnostic(`pi ${VERSION}, pi-env ${expected.piEnv}, daemon ${daemon.version}`);
});
