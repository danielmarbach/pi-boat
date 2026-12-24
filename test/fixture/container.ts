import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const DOCKERFILE = fileURLToPath(new URL("./Dockerfile", import.meta.url));
const IMAGE = `pi-boat-test-vm:${createHash("sha256").update(readFileSync(DOCKERFILE)).digest("hex").slice(0, 12)}`;

const live = new Set<string>();
const removeAll = () => {
	for (const name of live) spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
	live.clear();
};
process.on("exit", removeAll);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, () => {
		removeAll();
		process.exit(1);
	});
}

export function docker(...args: string[]): string {
	return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function buildImage(): void {
	if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0) return;
	execFileSync("docker", ["build", "-q", "-t", IMAGE, "-"], {
		input: readFileSync(DOCKERFILE),
		stdio: ["pipe", "ignore", "inherit"],
	});
}

export async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	await new Promise((resolve) => server.close(resolve));
	return port;
}

/** An Ubuntu VM stand-in with sshd. `stop`, `start` and `reboot` keep its disk, as boat does. */
export class VmContainer {
	readonly name: string;
	readonly sshPort: number;

	private constructor(name: string, sshPort: number) {
		this.name = name;
		this.sshPort = sshPort;
	}

	static async start(): Promise<VmContainer> {
		buildImage();
		const name = `pi-boat-test-${randomBytes(6).toString("hex")}`;
		live.add(name);
		const run = (port: number) =>
			// SYS_ADMIN only so that a test can give the "rebooted" VM a new boot id.
			docker(
				"run", "-d", "--name", name, "--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined",
				"-p", `127.0.0.1:${port}:22`, IMAGE,
			);
		let port = await freePort();
		for (let attempt = 1; ; attempt++) {
			try {
				run(port);
				break;
			} catch (error) {
				// Something else can take the free port before Docker binds it.
				if (attempt === 5 || !/address already in use|port is already allocated/.test(String(error))) throw error;
				docker("rm", "-f", name);
				port = await freePort();
			}
		}
		const vm = new VmContainer(name, port);
		await vm.#waitForSsh();
		return vm;
	}

	/** Run a command as the VM user and return its output. */
	exec(...argv: string[]): string {
		return docker("exec", "-u", "user", "-w", "/home/user", this.name, ...argv);
	}

	shell(script: string, ...args: string[]): string {
		return this.exec("bash", "-c", script, "bash", ...args);
	}

	/** Command lines of the running processes that contain `text`. */
	processes(text: string): string[] {
		return docker("exec", this.name, "ps", "-eo", "args")
			.split("\n")
			.filter((line) => line.includes(text));
	}

	stop(): void {
		docker("stop", "-t", "0", this.name);
	}

	async boot(): Promise<void> {
		docker("start", this.name);
		await this.#waitForSsh();
	}

	/** Kill every process, keep the disk and come up with a new boot id, like a VM whose kernel restarted. */
	async reboot(): Promise<void> {
		this.stop();
		await this.boot();
		docker(
			"exec", this.name, "sh", "-c",
			'cat /proc/sys/kernel/random/uuid > /run/boot_id && mount --bind /run/boot_id "$0"',
			"/proc/sys/kernel/random/boot_id",
		);
	}

	remove(): void {
		spawnSync("docker", ["rm", "-f", this.name], { stdio: "ignore" });
		live.delete(this.name);
	}

	async #waitForSsh(): Promise<void> {
		for (let attempt = 0; attempt < 200; attempt++) {
			const ready = spawnSync(
				"docker",
				["exec", this.name, "sh", "-c", "test -f /etc/ssh/ssh_host_ed25519_key.pub && pgrep -x sshd >/dev/null"],
				{ stdio: "ignore" },
			);
			if (ready.status === 0) return;
			await delay(100);
		}
		throw new Error(`sshd did not start: ${spawnSync("docker", ["logs", this.name], { encoding: "utf8" }).stderr}`);
	}
}
