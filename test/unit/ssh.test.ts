import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { sshArguments } from "@earendil-works/pi-env";
import { BoatCli, BoatGoneError } from "../../src/boat-cli.ts";
import { authorizeKey, ensureKeyPair, parseEndpoint, piEnvTarget, writeKnownHosts } from "../../src/ssh.ts";

describe("key and known-hosts files", () => {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), "pi-boat-test-"));
	});
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test("generates one private key and keeps it", async () => {
		const keys = path.join(directory, "keys with 'quotes'");
		const [first, second] = await Promise.all([ensureKeyPair(keys), ensureKeyPair(keys)]);
		assert.match(first.publicKey, /^ssh-ed25519 \S+/);
		assert.equal(second.publicKey, first.publicKey);
		assert.equal((await stat(first.privateKeyPath)).mode & 0o777, 0o600);
		await writeFile(`${first.privateKeyPath}.pub`, "ssh-ed25519 AAAAother\n");
		assert.equal((await ensureKeyPair(keys)).publicKey, first.publicKey);
		assert.deepEqual((await readdir(keys)).filter((name) => name.startsWith("keygen-")), []);
	});

	test("does not replace a key it cannot read", async () => {
		await writeFile(path.join(directory, "id_ed25519"), "not a key", { mode: 0o600 });
		await assert.rejects(ensureKeyPair(directory));
		assert.equal(await readFile(path.join(directory, "id_ed25519"), "utf8"), "not a key");
	});

	test("pins exactly one key under the alias", async () => {
		const file = path.join(directory, "known_hosts");
		await writeKnownHosts(file, "bx_1", "ssh-ed25519 AAAAfirst root@vm\n");
		await writeKnownHosts(file, "bx_1", "ssh-ed25519 AAAAsecond= root@vm\n");
		assert.equal(await readFile(file, "utf8"), "bx_1 ssh-ed25519 AAAAsecond=\n");
		assert.equal((await stat(file)).mode & 0o777, 0o600);
		for (const key of ["", "AAAA", "ssh-ed25519 AAAA\n* ssh-ed25519 BBBB", "@cert-authority AAAA", "ssh-ed25519 A$A"]) {
			await assert.rejects(writeKnownHosts(file, "bx_1", key), /not a public key/);
		}
		for (const alias of ["*", "a b", "a,b", "-x", ""]) {
			await assert.rejects(writeKnownHosts(file, alias, "ssh-ed25519 AAAA"), /Invalid host key alias/);
		}
		assert.equal(await readFile(file, "utf8"), "bx_1 ssh-ed25519 AAAAsecond=\n");
	});
});

test("parses the endpoint boat reports", () => {
	assert.deepEqual(parseEndpoint({ sshEndpoint: "192.0.2.1:19052", ip: "2001:db8::1" }), { host: "192.0.2.1", port: 19052 });
	assert.deepEqual(parseEndpoint({ sshEndpoint: "[2001:db8::2]:2222" }), { host: "2001:db8::2", port: 2222 });
	assert.deepEqual(parseEndpoint({ ip: "2001:db8::1" }), { host: "2001:db8::1", port: 22 });
	for (const sshEndpoint of ["host", "host:0", "host:65536", "-oProxyCommand=x:22", "-v:22", "a b:22", "a:1:2", ":22"]) {
		assert.throws(() => parseEndpoint({ sshEndpoint }), /Invalid SSH endpoint/);
	}
	assert.throws(() => parseEndpoint({}), /Invalid SSH endpoint/);
});

test("the pi-env target trusts only our key and pin, and forwards nothing", () => {
	const target = piEnvTarget({
		endpoint: { host: "192.0.2.1", port: 19052 },
		identityFile: "/x/id_ed25519",
		knownHostsFile: "/x/known_hosts",
		hostKeyAlias: "bx_1",
	});
	const args = sshArguments(target).join(" ");
	for (const expected of [
		"-F /dev/null", "-a", "StrictHostKeyChecking=yes", "UserKnownHostsFile=", "GlobalKnownHostsFile=none",
		"ForwardAgent=no", "IdentitiesOnly=yes", "HostKeyAlias=bx_1", "-l user", "-p 19052",
	]) {
		assert.ok(args.includes(expected), expected);
	}
});

describe("authorizing the key", () => {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(path.join(tmpdir(), "pi-boat-test-"));
	});
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	test("retries while boat exec still fails after ready, but not when boat is sure", async () => {
		const command = path.join(directory, "boat");
		const counter = path.join(directory, "calls");
		const reply = JSON.stringify({ exitCode: 0, stdout: "boot-1\nssh-ed25519 AAAA\n", stderr: "" });
		await writeFile(
			command,
			`#!/bin/sh\necho x >> '${counter}'\n[ "$(wc -l < '${counter}')" -ge 3 ] && { printf '%s' '${reply}'; exit 0; }\necho '{"event":"error","error":"not reachable yet","status":503}'\nexit 1\n`,
			{ mode: 0o755 },
		);
		const cli = new BoatCli({ command });
		await assert.rejects(authorizeKey(cli, "bx_1", "ssh-ed25519 AAAA"), /not reachable yet/);
		assert.deepEqual(await authorizeKey(cli, "bx_1", "ssh-ed25519 AAAA", { retryForMs: 10_000, retryDelayMs: 10 }), {
			bootId: "boot-1",
			hostKey: "ssh-ed25519 AAAA",
		});

		await writeFile(command, `#!/bin/sh\necho x >> '${counter}'\necho '{"code":"not_found","status":404,"error":"gone"}'\nexit 1\n`);
		const before = (await readFile(counter, "utf8")).length;
		await assert.rejects(authorizeKey(cli, "bx_1", "ssh-ed25519 AAAA", { retryForMs: 10_000, retryDelayMs: 10 }), BoatGoneError);
		assert.equal((await readFile(counter, "utf8")).length, before + 2);
	});
});
