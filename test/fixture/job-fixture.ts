import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Connection, sshConnection } from "@earendil-works/pi-env";
import { BoatCli, vmProblem } from "../../src/boat-cli.ts";
import { runOverPiEnv } from "../../src/job-vm.ts";
import { JobClient, type JobClientOptions, type JobRequest, type JobResult, type JobVm } from "../../src/jobs.ts";
import { authorizeKey, ensureKeyPair, parseEndpoint, piEnvTarget, writeKnownHosts } from "../../src/ssh.ts";
import { VmContainer } from "./container.ts";
import { type FakeBoat, installFakeBoat } from "./fake-boat-install.ts";
import { FaultProxy } from "./proxy.ts";

/** A container VM behind the fault proxy and the fake boat, reached the way production reaches a VM. */
export class VmFixture {
	readonly directory: string;
	readonly container: VmContainer;
	readonly proxies: FaultProxy[];
	readonly boat: FakeBoat;
	readonly cli: BoatCli;
	readonly id = "bx_test0001";
	bootId = "";
	#connection: Connection | undefined;

	private constructor(directory: string, container: VmContainer, proxies: FaultProxy[], boat: FakeBoat) {
		this.directory = directory;
		this.container = container;
		this.proxies = proxies;
		this.boat = boat;
		this.cli = new BoatCli({ command: boat.command });
	}

	static async start(): Promise<VmFixture> {
		const directory = await mkdtemp(path.join(tmpdir(), "pi-boat-test-"));
		const container = await VmContainer.start();
		const proxies = [await FaultProxy.start(container.sshPort), await FaultProxy.start(container.sshPort)];
		const boat = installFakeBoat(directory);
		boat.update((state) => {
			state.sandboxes["bx_test0001"] = {
				id: "bx_test0001",
				state: "ready",
				boots: 0,
				container: container.name,
				endpoints: proxies.map((proxy) => `127.0.0.1:${proxy.port}`),
			};
		});
		const fixture = new VmFixture(directory, container, proxies, boat);
		await fixture.connect();
		return fixture;
	}

	get connection(): Connection {
		return this.#connection as Connection;
	}

	/** The proxy the current endpoint points at. */
	get proxy(): FaultProxy {
		const sandbox = this.boat.state().sandboxes[this.id];
		return this.proxies[(sandbox?.boots ?? 0) % this.proxies.length] as FaultProxy;
	}

	/** Authorize, pin the host key and connect to wherever boat says the VM is now. */
	async connect(): Promise<void> {
		const key = await ensureKeyPair(path.join(this.directory, "key"));
		const { hostKey, bootId } = await authorizeKey(this.cli, this.id, key.publicKey);
		const knownHostsFile = path.join(this.directory, "known_hosts");
		await writeKnownHosts(knownHostsFile, this.id, hostKey);
		await this.#connection?.close();
		this.#connection = sshConnection(
			piEnvTarget({
				endpoint: parseEndpoint(await this.cli.info(this.id)),
				identityFile: key.privateKeyPath,
				knownHostsFile,
				hostKeyAlias: this.id,
			}),
		).connection;
		this.bootId = bootId;
	}

	/** The `JobVm` the session will build from the same parts. */
	jobVm(): JobVm {
		return {
			run: (program) => runOverPiEnv(this.connection, program),
			problem: (signal) => vmProblem(this.cli, this.id, signal),
			bootId: () => this.bootId,
		};
	}

	client(vm: JobVm = this.jobVm(), options: JobClientOptions = {}): JobClient {
		return new JobClient(vm, { retryDelayMs: () => 200, ...options });
	}

	async close(): Promise<void> {
		await this.#connection?.close();
		for (const proxy of this.proxies) await proxy.close();
		this.container.remove();
		await rm(this.directory, { recursive: true, force: true });
	}
}

/** A job being followed, with its output and status reports as they arrive. */
export function follow(client: JobClient, script: string, request: Partial<JobRequest> = {}) {
	const chunks: Buffer[] = [];
	const statuses: (string | undefined)[] = [];
	const controller = new AbortController();
	const waiting = new Set<() => void>();
	const notify = () => {
		for (const check of waiting) check();
	};
	const result: Promise<JobResult> = client.run({
		command: ["bash", "-c", script],
		cwd: "/home/user",
		signal: controller.signal,
		...request,
		onData: (bytes) => {
			chunks.push(bytes);
			notify();
		},
		onStatus: (status) => {
			statuses.push(status);
			notify();
		},
	});
	result.catch(() => {}).finally(notify);
	const output = () => Buffer.concat(chunks);
	/** Resolves once `condition` holds, checked whenever something arrives. */
	const until = (condition: () => boolean, timeoutMs = 90_000) =>
		new Promise<void>((resolve, reject) => {
			const check = () => {
				if (!condition()) return;
				done();
				resolve();
			};
			const timer = setTimeout(() => {
				done();
				reject(new Error(`Timed out; output ${JSON.stringify(output().toString().slice(-500))}, status ${statuses}`));
			}, timeoutMs);
			const done = () => {
				clearTimeout(timer);
				waiting.delete(check);
			};
			waiting.add(check);
			check();
		});
	return { result, chunks, statuses, output, until, cancel: () => controller.abort() };
}
