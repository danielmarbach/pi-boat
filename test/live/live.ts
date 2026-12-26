// pi-boat against a real boat VM. Costs money, so it only runs when asked: PI_BOAT_LIVE=1 npm run test:live
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PiRpc } from "../fixture/pi-rpc.ts";
import { FaultProxy } from "../fixture/proxy.ts";

if (process.env.PI_BOAT_LIVE !== "1") {
	console.error("test:live creates a real boat VM, which costs money. Set PI_BOAT_LIVE=1 to run it.");
	process.exit(1);
}
const realBoat = spawnSync("sh", ["-c", "command -v boat"], { encoding: "utf8" }).stdout.trim();
if (!realBoat) {
	console.error("test:live needs the `boat` CLI on PATH, signed in (`boat login`).");
	process.exit(1);
}

const PACKAGE = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
// pi-boat refuses checkouts in temporary folders.
const WORK_ROOT = process.platform === "darwin" ? "/Users/Shared" : path.join(homedir(), ".cache");
mkdirSync(WORK_ROOT, { recursive: true });
const directory = mkdtempSync(path.join(WORK_ROOT, "pi-boat-live-"));
const repo = path.join(directory, "repo");
const agentDir = path.join(directory, "agent");
const bin = path.join(directory, "bin");
for (const folder of [repo, agentDir, bin, path.join(repo, ".boat"), path.join(repo, ".pi")]) mkdirSync(folder, { recursive: true });

// The name pi-boat gives this repository's VM; the folder is new, so no other VM can have it.
const vmName = `pi-boat-repo-${createHash("sha256").update(repo).digest("hex").slice(0, 8)}`;

const readLines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const boat = (...args: string[]) => spawnSync(realBoat, args, { encoding: "utf8", timeout: 120_000 });

function creationRunning(): boolean {
	return readdirSync(directory).some((name) => {
		const pid = Number(/^creating-(\d+)$/.exec(name)?.[1]);
		if (!pid) return false;
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	});
}

let cleaned = false;
/** Delete every VM of this run, whatever happened. */
function cleanUp(): boolean {
	if (cleaned) return true;
	cleaned = true;
	for (const deadline = Date.now() + 200_000; creationRunning() && Date.now() < deadline; ) spawnSync("sleep", ["1"]);
	const ids = new Set(readLines(path.join(directory, "vms")));
	const listed = boat("list", "--all", "--json").stdout ?? "";
	try {
		const { sandboxes } = JSON.parse(listed) as { sandboxes: { id: string; name?: string }[] };
		for (const vm of sandboxes) if (vm.name === vmName) ids.add(vm.id);
	} catch {
		console.error(`Could not list VMs; check \`boat list\` for one named ${vmName}.`);
	}
	let gone = true;
	for (const id of ids) {
		if (boat("info", id, "--json").stdout.includes("not_found")) continue;
		console.log(`Deleting VM ${id}`);
		boat("delete", id, "--yes", "--json");
		let deleted = false;
		for (let attempt = 0; attempt < 30 && !deleted; attempt++) {
			deleted = boat("info", id, "--json").stdout.includes("not_found");
			if (!deleted) spawnSync("sleep", ["2"]);
		}
		if (!deleted) {
			console.error(`VM ${id} may still exist and cost money: boat delete ${id}`);
			gone = false;
		}
	}
	rmSync(directory, { recursive: true, force: true });
	return gone;
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
	process.on(signal, () => {
		console.error(`\n${signal}: deleting the VM, please wait`);
		cleanUp();
		process.exit(130);
	});
}

const proxy = await FaultProxy.start(() => {
	const target = readFileSync(path.join(directory, "target"), "utf8");
	const match = /^\[?(.*?)\]?:(\d+)$/.exec(target) as RegExpExecArray;
	return { host: match[1] as string, port: Number(match[2]) };
});
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const wrapper = [process.execPath, path.join(PACKAGE, "test", "live", "boat.ts"), directory, realBoat, String(proxy.port)];
writeFileSync(path.join(bin, "boat"), `#!/bin/sh\nexec ${wrapper.map(quote).join(" ")} "$@"\n`);
chmodSync(path.join(bin, "boat"), 0o755);

// Git and pi get nothing of this machine's configuration; HOME stays, `boat` keeps its login there.
const env: NodeJS.ProcessEnv = { ...process.env };
for (const name of Object.keys(env)) if (/^(PI_|GIT_|SSH_)/.test(name)) delete env[name];
const signingKey = path.join(directory, "signing-key");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "pi-boat live test", "-f", signingKey]);
const gitConfig = path.join(directory, "gitconfig");
writeFileSync(gitConfig, `[user]\n\tname = Live Test\n\temail = live@example.invalid\n\tsigningkey = ${signingKey}\n[gpg]\n\tformat = ssh\n`);
Object.assign(env, {
	PATH: `${bin}${path.delimiter}${process.env.PATH}`,
	PI_CODING_AGENT_DIR: agentDir,
	PI_OFFLINE: "1",
	GIT_CONFIG_GLOBAL: gitConfig,
	GIT_CONFIG_NOSYSTEM: "1",
});

writeFileSync(
	path.join(agentDir, "settings.json"),
	JSON.stringify({ packages: [PACKAGE], extensions: [path.join(PACKAGE, "test", "fixture", "test-extension.ts")] }),
);
const git = (...args: string[]) =>
	execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
writeFileSync(path.join(repo, "sentinel.txt"), "host\n");
writeFileSync(path.join(repo, ".boat", "setup.sh"), 'set -eu\necho ready > "$HOME/setup-ran"\n');
// A generous round trip limit: the measured one is to the proxy, and no second VM should be created.
writeFileSync(path.join(repo, ".pi", "boat.json"), JSON.stringify({ setup: ".boat/setup.sh", leaseMinutes: 30, maxRoundTripMs: 1000 }));
git("init", "-q", "-b", "main");
git("add", "--all");
git("commit", "-q", "-m", "live test");

const open = new Set<PiRpc>();
function startPi(): PiRpc {
	const args = ["--approve", "--tools", "read,bash,edit,write,grep,find,ls", "--boat-yes", "--boat"];
	const pi = new PiRpc({ args, cwd: repo, env });
	open.add(pi);
	return pi;
}

async function run(pi: PiRpc, name: string, args: object): Promise<string> {
	const [result] = await pi.run([name, args]);
	assert.equal(result?.isError, false, `${name}: ${result?.text}`);
	return result?.text ?? "";
}

const bash = (pi: PiRpc, command: string) => run(pi, "bash", { command });

const notifications = (pi: PiRpc) => pi.ui.filter((request) => request.method === "notify").map((request) => String(request.message));

async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
	const started = Date.now();
	process.stdout.write(`${name} ... `);
	const result = await work();
	console.log(`ok (${Math.round((Date.now() - started) / 1000)} s)`);
	return result;
}

let failed = false;
try {
	let pi = startPi();
	await step("create a VM, upload, run the setup script", async () => {
		assert.equal(await bash(pi, 'cat "$HOME/setup-ran" && cat sentinel.txt && uname -s'), "ready\nhost\nLinux\n");
	});
	const vmId = readLines(path.join(directory, "vms")).at(-1) as string;
	console.log(`VM ${vmId}`);

	await step("every tool runs in the VM", async () => {
		await run(pi, "write", { path: "new.txt", content: "one\ntwo\n" });
		await run(pi, "edit", { path: "new.txt", edits: [{ oldText: "two", newText: "three" }] });
		assert.match(await run(pi, "read", { path: "new.txt" }), /one\nthree/);
		assert.match(await run(pi, "grep", { pattern: "three" }), /new\.txt:2/);
		assert.match(await run(pi, "find", { pattern: "*.txt" }), /new\.txt/);
		assert.match(await run(pi, "ls", {}), /sentinel\.txt/);
		assert.equal((await pi.bash("cat new.txt")).output, "one\nthree\n");
		assert.equal(existsSync(path.join(repo, "new.txt")), false);
		assert.equal(readFileSync(path.join(repo, "sentinel.txt"), "utf8"), "host\n");
	});

	await step("a command survives a connection that is frozen for 40 seconds", async () => {
		const running = bash(pi, "for i in $(seq 1 60); do echo line $i; sleep 1; done");
		await delay(5_000);
		proxy.freeze();
		await delay(40_000);
		proxy.restore();
		assert.equal(await running, `${Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
	});

	await step("cancel stops the command in the VM", async () => {
		const running = pi.run(["bash", { command: "sleep 300" }]);
		await delay(5_000);
		await pi.send({ type: "abort" });
		await running;
		assert.equal(await bash(pi, "pgrep -f '^sleep 300' || echo stopped"), "stopped\n");
	});

	await step("stop and resume", async () => {
		assert.equal(boat("stop", vmId).status, 0);
		for (let attempt = 0; !boat("info", vmId, "--json").stdout.includes('"stopped"'); attempt++) {
			assert.ok(attempt < 90, "the VM did not stop");
			await delay(2_000);
		}
		// The machine can go on answering for minutes.
		for (const wait of [0, 45_000, 45_000]) {
			await delay(wait);
			await assert.rejects(pi.bash("echo late >> late.txt"), /is stopped, so nothing was run/);
			await assert.rejects(bash(pi, "echo late >> late.txt"), /is stopped, so nothing was run/);
		}
		await pi.prompt("/boat retry");
		assert.equal(await bash(pi, "ls late.txt 2>/dev/null || echo none"), "none\n");
		assert.equal(await bash(pi, "cat new.txt"), "one\nthree\n");
	});

	await step("collect at the end of the session", async () => {
		await bash(pi, "git add new.txt && git commit -q -m 'add new.txt' && echo uncommitted >> sentinel.txt");
		const inVm = (await bash(pi, "git rev-parse HEAD")).trim();
		await pi.close();
		assert.equal(git("rev-parse", `refs/boat/${vmId}/tip`), inVm);
	});

	await step("deliver, signed, and fast-forward", async () => {
		pi = startPi();
		await bash(pi, "true");
		pi.selections.push("Deliver");
		await pi.prompt("/boat deliver");
		assert.equal(git("log", "-1", "--format=%s|%an"), "add new.txt|Live Test", notifications(pi).join("\n"));
		const signers = path.join(directory, "signers");
		writeFileSync(signers, `live ${readFileSync(`${signingKey}.pub`, "utf8")}`);
		git("-c", `gpg.ssh.allowedSignersFile=${signers}`, "verify-commit", "HEAD");
		assert.equal((await bash(pi, "git rev-parse HEAD")).trim(), git("rev-parse", "HEAD"));
		assert.equal(await bash(pi, "git status --porcelain"), " M sentinel.txt\n");
	});

	await step("remove the VM", async () => {
		await bash(pi, "git checkout -q -- sentinel.txt");
		await pi.prompt("/boat rm");
		assert.match(notifications(pi).at(-1) ?? "", new RegExp(`VM ${vmId} was removed`));
		assert.match(boat("info", vmId, "--json").stdout, /not_found/);
		await pi.close();
	});
	console.log("The live test passed.");
} catch (error) {
	failed = true;
	console.error("\nThe live test failed.");
	console.error(error);
} finally {
	for (const pi of open) await pi.close();
	await proxy.close();
	if (!cleanUp()) failed = true;
}
process.exit(failed ? 1 : 0);
