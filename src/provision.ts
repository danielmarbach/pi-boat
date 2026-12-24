import { createHash } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Binding, boatDir, isBinding, removeRecord, type VmRecord, writeRecord } from "./binding.ts";
import { type BoatCli, BoatGoneError, uploadRefusal } from "./boat-cli.ts";
import { tipRef } from "./commits.ts";
import type { BoatConfig } from "./config.ts";
import { collectedUndelivered } from "./deliver.ts";
import { type VmAddress, VmLink } from "./link.ts";
import { decidePlacement, measureRoundTrip } from "./placement.ts";
import { authorizeKey, ensureKeyPair, parseEndpoint, writeKnownHosts } from "./ssh.ts";

export interface ProvisionContext {
	cli: BoatCli;
	agentDir: string;
	repoPath: string;
	config: BoatConfig;
	signal: AbortSignal;
	progress: (text: string) => void;
	warn: (text: string) => void;
}

type ReachContext = Pick<ProvisionContext, "cli" | "agentDir" | "signal" | "progress"> & {
	config: Pick<BoatConfig, "leaseMinutes">;
};

export interface Provisioned {
	link: VmLink;
	address: VmAddress;
}

const READY_TIMEOUT_MS = 180_000;
const AUTHORIZE_TIMEOUT_MS = 90_000;

/**
 * The VM of a repository, running and reachable: the recorded one, resumed if it was stopped, else a new one.
 * Nothing of the repository is sent to it here.
 */
export async function provision(context: ProvisionContext, record: VmRecord | undefined): Promise<Provisioned> {
	const { cli, agentDir, repoPath, config, signal, progress } = context;
	const key = await ensureKeyPair(path.join(boatDir(agentDir), "key"));
	let existing = record?.vmId;

	for (let replacements = 0; ; ) {
		signal.throwIfAborted();
		let vmId = existing;
		if (vmId !== undefined && !(await usable(context, vmId))) {
			context.warn(await forgotten(vmId, record));
			await removeRecord(agentDir, repoPath);
			vmId = undefined;
		}
		const isNew = vmId === undefined;
		if (vmId === undefined) {
			progress("creating a VM");
			let persisted = Promise.resolve();
			// Not cancelled: a VM that was asked for must end up recorded, or it runs unnoticed.
			vmId = await cli
				.create(
					{ name: vmName(repoPath), type: config.machine, ttlSeconds: config.leaseMinutes * 60 },
					(created) => {
						persisted = writeRecord(agentDir, { vmId: created, repoPath });
					},
				)
				.finally(() => persisted);
			signal.throwIfAborted();
		}

		progress(`connecting to ${vmId}`);
		const named = (error: Error) => {
			throw new Error(error.message.includes(vmId) ? error.message : `${error.message} (VM ${vmId})`, { cause: error });
		};
		const { bootId, knownHostsFile, endpoint, sandbox } = await reach(context, vmId, key.publicKey).catch(named);
		// After a create and after a resume alike, before anything of the repository goes there.
		const refusal = uploadRefusal(sandbox);
		if (refusal !== undefined) throw new Error(`Nothing is uploaded to VM ${vmId}: ${refusal}. /boat rm deletes it.`);

		const roundTripMs = await measureRoundTrip(endpoint, { signal }).catch(named);
		const placement = decidePlacement({ roundTripMs, maxRoundTripMs: config.maxRoundTripMs, isNew, replacements });
		const distance = `${vmId} is ${Math.round(roundTripMs)} ms away (maxRoundTripMs is ${config.maxRoundTripMs})`;
		if (placement === "replace") {
			progress(`${distance}, replacing it`);
			await cli.delete(vmId, { signal });
			await removeRecord(agentDir, repoPath);
			existing = undefined;
			replacements++;
			continue;
		}
		if (placement === "warn") context.warn(`${distance}; commands will feel slow.`);

		const address = { vmId, endpoint, identityFile: key.privateKeyPath, knownHostsFile, bootId };
		return { link: new VmLink(cli, address), address };
	}
}

/** The recorded VM for a command of the user: resumed if it was stopped, never created or replaced. */
export async function reconnect(context: ReachContext, vmId: string): Promise<Provisioned> {
	const key = await ensureKeyPair(path.join(boatDir(context.agentDir), "key"));
	if (!(await usable(context, vmId))) throw new BoatGoneError(`The VM ${vmId} of this repository no longer exists`);
	const { bootId, knownHostsFile, endpoint } = await reach(context, vmId, key.publicKey);
	const address = { vmId, endpoint, identityFile: key.privateKeyPath, knownHostsFile, bootId };
	return { link: new VmLink(context.cli, address), address };
}

/** Authorize the key, pin the host key and start the lease. */
async function reach({ cli, agentDir, config, signal }: ReachContext, vmId: string, publicKey: string) {
	const { hostKey, bootId } = await authorizeKey(cli, vmId, publicKey, { signal, retryForMs: AUTHORIZE_TIMEOUT_MS });
	const knownHostsFile = path.join(boatDir(agentDir), "known_hosts", vmId);
	await writeKnownHosts(knownHostsFile, vmId, hostKey);
	const sandbox = await cli.info(vmId, { signal });
	const endpoint = parseEndpoint(sandbox);
	await cli.extend(vmId, config.leaseMinutes * 60, { signal });
	return { bootId, knownHostsFile, endpoint, sandbox };
}

/** Bring a recorded VM to a usable state; false when it no longer exists. */
async function usable({ cli, signal, progress }: ReachContext, vmId: string): Promise<boolean> {
	const deadline = Date.now() + READY_TIMEOUT_MS;
	for (let resumed = false; ; ) {
		let state: string;
		try {
			state = (await cli.info(vmId, { signal })).state;
		} catch (error) {
			if (error instanceof BoatGoneError) return false;
			throw error;
		}
		if (state === "ready" || state === "idle") return true;
		if (state === "error") throw new Error(`The VM ${vmId} is in the error state; delete it with \`boat delete ${vmId}\``);
		if (Date.now() > deadline) throw new Error(`The VM ${vmId} is still ${state}`);
		if (!resumed && (state === "stopped" || state === "archived")) {
			progress(`resuming ${vmId}`);
			await cli.resume(vmId, { signal });
			resumed = true;
		} else {
			progress(`waiting for ${vmId} (${state})`);
			await delay(2000, undefined, { signal });
		}
	}
}

/** boat answers "not found" also for a VM of another account, so say which VM and what of it is still here. */
async function forgotten(vmId: string, record: VmRecord | Binding | undefined): Promise<string> {
	const open = isBinding(record) ? await collectedUndelivered(record).catch(() => [tipRef(vmId)]) : [];
	const kept = open.length === 0 ? "" : ` Its commits that you have not delivered stay in ${tipRef(vmId)}.`;
	return `boat does not know the VM ${vmId} of this repository: it was deleted, or you are signed in to another boat account. Creating a new one.${kept}`;
}

function vmName(repoPath: string): string {
	const folder = path.basename(repoPath).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
	const hash = createHash("sha256").update(repoPath).digest("hex").slice(0, 8);
	return `pi-boat-${folder.slice(0, 24) || "repo"}-${hash}`;
}
