import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Endpoint } from "./ssh.ts";

/** What the host knows about a repository's VM, in `<agentDir>/boat/repos/<hash>.json`. */
export interface VmRecord {
	vmId: string;
	repoPath: string;
}

/** A record of a VM that preparation finished for: everything needed to connect to it. */
export interface Binding extends VmRecord {
	endpoint: Endpoint;
	identityFile: string;
	knownHostsFile: string;
	bootId: string;
	branch: string;
	/** The last host commit that was uploaded; what the VM's branch has beyond it was made in the VM. */
	baseCommit: string;
	exclude: string[];
	leaseMinutes: number;
	/** Hash of the setup script that last succeeded in this VM. */
	setupHash?: string | undefined;
}

export const boatDir = (agentDir: string) => path.join(agentDir, "boat");

const recordFile = (agentDir: string, repoPath: string) =>
	path.join(boatDir(agentDir), "repos", `${createHash("sha256").update(repoPath).digest("hex").slice(0, 32)}.json`);

async function readJson(file: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${file}: ${(error as Error).message}`);
	}
}

async function writeJson(file: string, value: unknown): Promise<void> {
	await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
	await writeFile(temporary, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
	await rename(temporary, file);
}

export async function readRecord(agentDir: string, repoPath: string): Promise<VmRecord | Binding | undefined> {
	const file = recordFile(agentDir, repoPath);
	const value = (await readJson(file)) as Partial<Binding> | undefined;
	if (value === undefined) return undefined;
	if (value.repoPath !== repoPath || typeof value.vmId !== "string") throw new Error(`Not a record of ${repoPath}: ${file}`);
	return value as VmRecord | Binding;
}

export const isBinding = (record: VmRecord | Binding | undefined): record is Binding => record !== undefined && "bootId" in record;

export async function writeRecord(agentDir: string, record: VmRecord | Binding): Promise<void> {
	await writeJson(recordFile(agentDir, record.repoPath), record);
}

export async function removeRecord(agentDir: string, repoPath: string): Promise<void> {
	await rm(recordFile(agentDir, repoPath), { force: true });
}

const approvalsFile = (agentDir: string) => path.join(boatDir(agentDir), "approvals.json");

/** What an approval covered, part by part, so that the next dialog can say what changed. */
export interface ApprovedParts {
	/** Each setting as JSON. */
	settings: Record<string, string>;
	setupScript: string;
	/** A hash of each uploaded skill. */
	skills: Record<string, string>;
}

export interface Approval {
	hash: string;
	/** Missing in approvals that were stored as the hash alone. */
	parts?: ApprovedParts;
}

const isObject = (value: unknown) => typeof value === "object" && value !== null;

const isParts = (parts: ApprovedParts | undefined): parts is ApprovedParts =>
	isObject(parts) && isObject(parts?.settings) && isObject(parts?.skills) && typeof parts?.setupScript === "string";

export async function readApproval(agentDir: string, repoPath: string): Promise<Approval | undefined> {
	const approvals = (await readJson(approvalsFile(agentDir))) as Record<string, string | Partial<Approval> | null> | undefined;
	const entry = approvals?.[repoPath];
	if (typeof entry === "string") return { hash: entry };
	if (typeof entry?.hash !== "string") return undefined;
	return isParts(entry.parts) ? { hash: entry.hash, parts: entry.parts } : { hash: entry.hash };
}

export async function storeApproval(agentDir: string, repoPath: string, approval: Required<Approval>): Promise<void> {
	const approvals = ((await readJson(approvalsFile(agentDir))) ?? {}) as Record<string, string | Approval>;
	await writeJson(approvalsFile(agentDir), { ...approvals, [repoPath]: approval });
}

export function changedParts(before: ApprovedParts, now: ApprovedParts): string[] {
	const differing = (a: Record<string, string> = {}, b: Record<string, string> = {}) =>
		[...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => a[key] !== b[key]);
	return [
		...differing(before.settings, now.settings),
		...(before.setupScript === now.setupScript ? [] : ["the setup script"]),
		...differing(before.skills, now.skills).map((name) => `skill ${name}`),
	];
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Remove the lock of a process that is gone. Renaming takes it in one step, so two waiters can't both remove it; if
 * another waiter took over in the meantime, what was renamed is their fresh lock, which goes back.
 */
async function removeStaleLock(lock: string, owner: number, aside: string): Promise<void> {
	try {
		await rename(lock, aside);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (Number(await readFile(aside, "utf8")) !== owner) {
		await link(aside, lock).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
	}
	await rm(aside, { force: true });
}

/** One preparation or removal per repository at a time, across pi processes. */
export async function withRepoLock<T>(agentDir: string, repoPath: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
	const lock = `${recordFile(agentDir, repoPath)}.lock`;
	const mine = `${lock}.${randomBytes(6).toString("hex")}`;
	await mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
	await writeFile(mine, String(process.pid), { mode: 0o600 });
	try {
		for (;;) {
			signal.throwIfAborted();
			try {
				// `link` never replaces, and the file has its content from the start.
				await link(mine, lock);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const owner = Number(await readFile(lock, "utf8").catch(() => ""));
			if (owner > 0 && !isAlive(owner)) await removeStaleLock(lock, owner, `${mine}.stale`);
			else await delay(200, undefined, { signal });
		}
		try {
			return await run();
		} finally {
			await rm(lock, { force: true });
		}
	} finally {
		await rm(mine, { force: true });
	}
}
