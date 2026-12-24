import { connect, createServer, type Server, type Socket } from "node:net";

/** A TCP proxy in front of the VM that can lose the network in the ways a laptop does. */
export class FaultProxy {
	readonly port: number;
	readonly #server: Server;
	readonly #pairs = new Set<{ client: Socket; upstream: Socket }>();
	#forwardReplies = true;
	#frozen = false;
	#down = false;

	private constructor(server: Server, port: number) {
		this.#server = server;
		this.port = port;
	}

	/** `target` is a port on this machine, or says where each new connection goes. */
	static async start(target: number | (() => { host: string; port: number })): Promise<FaultProxy> {
		let proxy: FaultProxy;
		const to = typeof target === "number" ? () => ({ host: "127.0.0.1", port: target }) : target;
		const server = createServer((client) => proxy.#accept(client, to()));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		proxy = new FaultProxy(server, (server.address() as { port: number }).port);
		return proxy;
	}

	#accept(client: Socket, target: { host: string; port: number }): void {
		if (this.#down) {
			client.destroy();
			return;
		}
		const upstream = connect(target);
		const pair = { client, upstream };
		this.#pairs.add(pair);
		const end = () => {
			client.destroy();
			upstream.destroy();
			this.#pairs.delete(pair);
		};
		for (const socket of [client, upstream]) socket.on("error", end).on("close", end);
		client.on("data", (data) => {
			if (!this.#frozen) upstream.write(data);
		});
		upstream.on("data", (data) => {
			if (!this.#frozen && this.#forwardReplies) client.write(data);
		});
	}

	/** Break every open connection. */
	drop(): void {
		for (const { client, upstream } of this.#pairs) {
			client.destroy();
			upstream.destroy();
		}
		this.#pairs.clear();
	}

	/** Keep the connections open but let nothing through, in either direction. */
	freeze(): void {
		this.#frozen = true;
	}

	/** Requests still reach the VM but nothing comes back, as when the network dies after sending. */
	swallowReplies(): void {
		this.#forwardReplies = false;
	}

	/** Refuse new connections and break open ones until `restore`. */
	cut(): void {
		this.#down = true;
		this.drop();
	}

	/** Let new connections work again; frozen ones are beyond repair and are broken. */
	restore(): void {
		if (this.#frozen || !this.#forwardReplies) this.drop();
		this.#frozen = false;
		this.#forwardReplies = true;
		this.#down = false;
	}

	async close(): Promise<void> {
		this.drop();
		await new Promise((resolve) => this.#server.close(resolve));
	}
}
