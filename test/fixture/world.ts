import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VmContainer } from "./container.ts";
import { type FakeBoat, installFakeBoat } from "./fake-boat-install.ts";
import { type PiOptions, PiRpc, printPi } from "./pi-rpc.ts";
import { FaultProxy } from "./proxy.ts";

export const PACKAGE = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const TEST_EXTENSION = path.join(PACKAGE, "test", "fixture", "test-extension.ts");
export const SUBAGENTS = path.join(PACKAGE, "node_modules", "pi-subagents");

export interface Vm {
	id: string;
	container: VmContainer;
	proxies: FaultProxy[];
}

export interface WorldOptions {
	/** How many VMs `boat new` can hand out. */
	vms?: number;
	/** pi packages of the user settings; pi-boat by default. */
	packages?: string[];
	/** More user settings. */
	settings?: object;
	/** `.pi/boat.json` of the repository. */
	config?: object;
	/** Committed files besides the sentinel. */
	files?: Record<string, string>;
	/** The branch of the repository; `main` by default. */
	branch?: string;
	/** Give the host an identity and a throwaway ssh signing key, in a git config of the test. */
	signing?: boolean;
}

// pi-boat refuses checkouts in temporary folders, and pi distrusts a project below a folder with `.agents/skills`.
const WORK_ROOT = process.platform === "darwin" ? "/Users/Shared" : path.join(homedir(), ".cache");

/** A host with a repository, pi's settings and a fake boat, and containers as the VMs. */
export class World {
	readonly directory: string;
	readonly repo: string;
	readonly agentDir: string;
	readonly dump: string;
	readonly boat: FakeBoat;
	readonly vms: Vm[] = [];
	readonly env: NodeJS.ProcessEnv;
	readonly #running = new Set<PiRpc>();

	private constructor(directory: string, options: WorldOptions) {
		this.directory = directory;
		this.repo = path.join(directory, "repo");
		this.agentDir = path.join(directory, "agent");
		this.dump = path.join(directory, "dump");
		for (const folder of [this.repo, this.agentDir, this.dump, path.join(directory, "home"), path.join(directory, "tmp")]) {
			mkdirSync(folder, { recursive: true });
		}
		this.boat = installFakeBoat(directory);
		const docker = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();
		// Git on macOS makes up an identity from the account, on Linux it refuses.
		const gitconfig = path.join(directory, "gitconfig");
		writeFileSync(gitconfig, "[user]\n\tuseConfigOnly = true\n");
		// Nothing of the surrounding environment, so that a pi session running the tests can't leak into them.
		this.env = {
			PATH: [path.dirname(this.boat.command), path.dirname(process.execPath), path.dirname(docker), "/usr/bin", "/bin"].join(":"),
			HOME: path.join(directory, "home"),
			TMPDIR: path.join(directory, "tmp"),
			PI_CODING_AGENT_DIR: this.agentDir,
			PI_OFFLINE: "1",
			PI_BOAT_TEST_DUMP: this.dump,
			GIT_CONFIG_GLOBAL: gitconfig,
			GIT_CONFIG_NOSYSTEM: "1",
			DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(homedir(), ".docker"),
			...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
		};
		this.settings({ packages: options.packages ?? [PACKAGE], ...options.settings });
		if (options.signing) this.#configureSigning();
		this.git("init", "-q", "-b", options.branch ?? "main");
		this.commit({
			"sentinel.txt": "host\n",
			...(options.config ? { ".pi/boat.json": JSON.stringify(options.config) } : {}),
			...options.files,
		});
		this.write(path.join(directory, "sentinel"), "host\n");
	}

	static async start(options: WorldOptions = {}): Promise<World> {
		mkdirSync(WORK_ROOT, { recursive: true });
		const world = new World(mkdtempSync(path.join(WORK_ROOT, "pi-boat-test-")), options);
		for (let index = 0; index < (options.vms ?? 1); index++) await world.addVm();
		return world;
	}

	/** The public key the host signs with. */
	get signingKey(): string {
		return readFileSync(path.join(this.directory, "signing-key.pub"), "utf8");
	}

	#configureSigning(): void {
		const key = path.join(this.directory, "signing-key");
		execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "pi-boat test", "-f", key]);
		const config = path.join(this.directory, "gitconfig");
		writeFileSync(config, `[user]\n\tname = Host User\n\temail = host@example.invalid\n\tsigningkey = ${key}\n[gpg]\n\tformat = ssh\n`);
		this.env.GIT_CONFIG_GLOBAL = config;
	}

	settings(settings: object): void {
		writeFileSync(path.join(this.agentDir, "settings.json"), JSON.stringify({ extensions: [TEST_EXTENSION], ...settings }));
	}

	async addVm(): Promise<Vm> {
		const container = await VmContainer.start();
		const proxies = [await FaultProxy.start(container.sshPort), await FaultProxy.start(container.sshPort)];
		const vm = { id: `bx_test000${this.vms.length + 1}`, container, proxies };
		this.vms.push(vm);
		this.boat.update((state) => {
			state.next.push({ id: vm.id, container: container.name, endpoints: proxies.map((proxy) => `127.0.0.1:${proxy.port}`) });
		});
		return vm;
	}

	/** The first VM. */
	get vm(): Vm {
		return this.vms[0] as Vm;
	}

	/** Run a bash script in the first VM, in the repository when it is there. */
	inVm(script: string, vm: Vm = this.vm): string {
		return vm.container.shell(`cd "$1" 2>/dev/null; ${script}`, this.repo);
	}

	write(file: string, content: string): void {
		mkdirSync(path.dirname(path.resolve(this.repo, file)), { recursive: true });
		writeFileSync(path.resolve(this.repo, file), content);
	}

	read(file: string): string | undefined {
		const full = path.resolve(this.repo, file);
		return existsSync(full) ? readFileSync(full, "utf8") : undefined;
	}

	git(...args: string[]): string {
		return execFileSync("git", ["-C", this.repo, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], {
			encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		});
	}

	commit(files: Record<string, string>): void {
		for (const [file, content] of Object.entries(files)) this.write(file, content);
		this.git("add", "--", ...Object.keys(files));
		this.git("commit", "-q", "-m", "files");
	}

	options(args: string[], cwd = this.repo): PiOptions {
		return { args, cwd, env: this.env };
	}

	pi(args: string[] = ["--boat"], cwd?: string): PiRpc {
		const pi = new PiRpc(this.options(args, cwd));
		this.#running.add(pi);
		return pi;
	}

	print(args: string[]) {
		return printPi(this.options(args));
	}

	/** The requests the scripted model got, in order. */
	contexts(): { messages: { role: string; content?: unknown }[]; [key: string]: unknown }[] {
		return readdirSync(this.dump)
			.sort()
			.map((file) => JSON.parse(readFileSync(path.join(this.dump, file), "utf8")));
	}

	record(): Record<string, unknown> | undefined {
		const folder = path.join(this.agentDir, "boat", "repos");
		const file = existsSync(folder) ? readdirSync(folder).find((name) => name.endsWith(".json")) : undefined;
		return file ? JSON.parse(readFileSync(path.join(folder, file), "utf8")) : undefined;
	}

	async close(): Promise<void> {
		for (const pi of this.#running) await pi.close();
		for (const vm of this.vms) {
			for (const proxy of vm.proxies) await proxy.close();
			vm.container.remove();
		}
		rmSync(this.directory, { recursive: true, force: true });
	}
}
