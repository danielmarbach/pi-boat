// The `boat` on PATH during the live test: the real one, with the VM's SSH endpoint replaced by the test's proxy,
// and every VM it creates written down so that the test can delete it.
import { spawn } from "node:child_process";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const [directory, boat, proxyPort, ...args] = process.argv.slice(2) as [string, string, string, ...string[]];
const creating = args[0] === "new" ? path.join(directory, `creating-${process.pid}`) : undefined;
if (creating) {
	writeFileSync(creating, "");
	// A VM that is being created has to be written down, also when the test is being stopped.
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
	process.stdout.on("error", () => {});
}

const child = spawn(boat, args, { stdio: ["ignore", "pipe", "inherit"], detached: creating !== undefined });
for await (let line of createInterface({ input: child.stdout })) {
	let value: { id?: string; sandbox?: { sshEndpoint?: string; ip?: string } } | undefined;
	try {
		value = JSON.parse(line);
	} catch {}
	if (creating && value?.id) appendFileSync(path.join(directory, "vms"), `${value.id}\n`);
	const vm = args[0] === "info" ? value?.sandbox : undefined;
	if (vm && (vm.sshEndpoint || vm.ip)) {
		writeFileSync(path.join(directory, "target"), vm.sshEndpoint ?? `[${vm.ip}]:22`);
		vm.sshEndpoint = `127.0.0.1:${proxyPort}`;
		line = JSON.stringify(value);
	}
	process.stdout.write(`${line}\n`);
}
process.exitCode = await new Promise<number>((resolve) => {
	if (child.exitCode !== null) resolve(child.exitCode);
	else child.on("close", (code) => resolve(code ?? 1));
});
if (creating) rmSync(creating, { force: true });
