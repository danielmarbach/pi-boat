import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { SshConnectOptions } from "@earendil-works/pi-env";
import { type BoatCli, BoatError, BoatGoneError, BoatUnauthorizedError, type CallOptions, type ExecResult } from "./boat-cli.ts";

const run = promisify(execFile);

export interface KeyPair {
	privateKeyPath: string;
	/** The `ssh-ed25519 AAAA…` line. */
	publicKey: string;
}

/** The pi-boat SSH key in `directory`, generated on first use. It is used for nothing else. */
export async function ensureKeyPair(directory: string): Promise<KeyPair> {
	const privateKeyPath = path.join(directory, "id_ed25519");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	let publicKey = await readPublicKey(privateKeyPath);
	if (publicKey === undefined) {
		const temporary = await mkdtemp(path.join(directory, "keygen-"));
		try {
			const generated = path.join(temporary, "key");
			await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "pi-boat", "-f", generated]);
			// `link` never replaces: if another process was faster, its key is the one.
			await link(generated, privateKeyPath).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EEXIST") throw error;
			});
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
		publicKey = await readPublicKey(privateKeyPath);
		if (publicKey === undefined) throw new Error(`Cannot read the SSH key ${privateKeyPath}`);
	}
	return { privateKeyPath, publicKey };
}

async function readPublicKey(privateKeyPath: string): Promise<string | undefined> {
	try {
		// Derived from the private key, so a stale or edited .pub file can't name another key.
		const { stdout } = await run("ssh-keygen", ["-y", "-P", "", "-f", privateKeyPath]);
		return stdout.trim();
	} catch (error) {
		if (/No such file/.test((error as { stderr?: string }).stderr ?? "")) return undefined;
		throw error;
	}
}

const HOST_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,3}$/;
const HOST_KEY_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Trust exactly `hostKey` for `alias`; the file belongs to one VM and is replaced. */
export async function writeKnownHosts(file: string, alias: string, hostKey: string): Promise<void> {
	const key = hostKey.trim().split(/[ \t]+/).slice(0, 2).join(" ");
	if (!HOST_KEY_ALIAS.test(alias)) throw new Error(`Invalid host key alias: ${JSON.stringify(alias)}`);
	if (/[\r\n]/.test(hostKey.trim()) || !HOST_KEY.test(key)) throw new Error("The VM's host key is not a public key");
	await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.tmp`;
	await writeFile(temporary, `${alias} ${key}\n`, { mode: 0o600 });
	await rename(temporary, file);
}

export interface Endpoint {
	host: string;
	port: number;
}

/** Where sshd answers: `sshEndpoint` ("host:port") when boat gives one, else port 22 of the VM's address. */
export function parseEndpoint(vm: { sshEndpoint?: string | undefined; ip?: string | undefined }): Endpoint {
	let host = vm.ip;
	let port = 22;
	if (vm.sshEndpoint !== undefined) {
		const match = /^(?:\[([^\]]*)\]|([^:\[\]]*)):([0-9]{1,5})$/.exec(vm.sshEndpoint);
		if (!match) throw new Error(`Invalid SSH endpoint: ${JSON.stringify(vm.sshEndpoint)}`);
		host = match[1] ?? match[2];
		port = Number(match[3]);
	}
	if (!host || !/^[A-Za-z0-9:._-]+$/.test(host) || host.startsWith("-") || port < 1 || port > 65_535) {
		throw new Error(`Invalid SSH endpoint: ${JSON.stringify(vm.sshEndpoint ?? vm.ip)}`);
	}
	return { host, port };
}

/** The pi-env target for a VM: only our key and our pin, nothing from the user's ssh configuration. */
export function piEnvTarget(options: {
	endpoint: Endpoint;
	identityFile: string;
	knownHostsFile: string;
	hostKeyAlias: string;
}): SshConnectOptions {
	return {
		host: options.endpoint.host,
		port: options.endpoint.port,
		user: "user",
		identityFile: options.identityFile,
		knownHostsFile: options.knownHostsFile,
		hostKeyAlias: options.hostKeyAlias,
		configFile: "/dev/null",
	};
}

const AUTHORIZE_SCRIPT = `set -e
umask 077
mkdir -p "$HOME/.ssh"
grep -qxF -- "$1" "$HOME/.ssh/authorized_keys" 2>/dev/null || printf '\\n%s\\n' "$1" >> "$HOME/.ssh/authorized_keys"
cat /proc/sys/kernel/random/boot_id
cat /etc/ssh/ssh_host_ed25519_key.pub`;

/** Authorize our key and read the host key and boot id over boat's authenticated channel. */
export async function authorizeKey(
	cli: BoatCli,
	id: string,
	publicKey: string,
	call: CallOptions & { retryForMs?: number; retryDelayMs?: number } = {},
): Promise<{ hostKey: string; bootId: string }> {
	const { retryForMs = 0, retryDelayMs = 2000 } = call;
	const deadline = Date.now() + retryForMs;
	let result: ExecResult;
	for (;;) {
		try {
			result = await cli.exec(id, ["sh", "-c", AUTHORIZE_SCRIPT, "sh", publicKey], call);
			break;
		} catch (error) {
			// Right after `ready`, `boat exec` can fail for some seconds.
			const definite = error instanceof BoatUnauthorizedError || error instanceof BoatGoneError;
			if (definite || !(error instanceof BoatError) || Date.now() >= deadline) throw error;
			await delay(retryDelayMs, undefined, { signal: call.signal });
		}
	}
	const [bootId, hostKey] = result.stdout.trim().split("\n");
	if (result.exitCode !== 0 || !bootId || !hostKey) {
		throw new BoatError(`Cannot authorize the SSH key: ${result.stderr.trim()}`, { sandboxId: id });
	}
	return { hostKey, bootId };
}
