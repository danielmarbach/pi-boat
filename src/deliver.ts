// Re-creating the VM's commits on the host, under the host's identity and signature.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DeliveryError, printable, readCommit, tipRef, type VmCommit } from "./commits.ts";
import { git, isAncestor, OBJECT_ID, succeeds } from "./repo.ts";

const run = promisify(execFile);
const SIGNING_TIMEOUT_MS = 120_000;

export interface Signing {
	sign: boolean;
	ssh: boolean;
}

const setting = (root: string, key: string, type: "bool" | "path" | undefined = undefined) =>
	git(root, ["config", ...(type ? [`--type=${type}`] : []), "--get", key]).then(
		(out) => out.replace(/\n$/, ""),
		() => undefined,
	);

/**
 * Commits are signed when the user's git config says to, or names a key and says nothing. `ask`: it names a key but
 * says not to sign, for instance because the key is not at hand in this repository, so the user decides.
 */
export async function signingSetup(root: string): Promise<Signing & { ask: boolean }> {
	const ssh = (await setting(root, "gpg.format")) === "ssh";
	const wanted = await setting(root, "commit.gpgsign", "bool");
	const key =
		(await setting(root, "user.signingkey")) !== undefined ||
		(ssh && (await setting(root, "gpg.ssh.defaultKeyCommand")) !== undefined);
	return { sign: wanted === "true" || (wanted === undefined && key), ssh, ask: wanted === "false" && key };
}

const PUBLIC_KEY = /^(?:ssh-|ecdsa-|sk-)\S+ +\S+/;

async function sshPublicKey(root: string): Promise<string> {
	let key = await setting(root, "user.signingkey", "path");
	if (key === undefined) {
		const command = await setting(root, "gpg.ssh.defaultKeyCommand");
		if (command === undefined) throw new DeliveryError("Signing with ssh needs user.signingkey in your git config");
		// From the user's own git config, which names a command line.
		key = (await run("sh", ["-c", command], { cwd: root })).stdout.split("\n")[0] ?? "";
	}
	key = key.replace(/^key::/, "");
	const found = PUBLIC_KEY.exec(key)?.[0];
	if (found) return found;
	const file = path.resolve(root, key);
	for (const candidate of [`${file}.pub`, file]) {
		const text = await readFile(candidate, "utf8").catch(() => "");
		const inFile = PUBLIC_KEY.exec(text)?.[0];
		if (inFile) return inFile;
	}
	const derived = await run("ssh-keygen", ["-y", "-P", "", "-f", file]).catch(() => {
		throw new DeliveryError(`Cannot read the public key of ${file}; put it next to the key as ${file}.pub`);
	});
	return PUBLIC_KEY.exec(derived.stdout)?.[0] ?? "";
}

async function verifySignature(root: string, id: string, signing: Signing): Promise<void> {
	if (!signing.ssh) {
		await git(root, ["verify-commit", id]);
		return;
	}
	const directory = await mkdtemp(path.join(tmpdir(), "pi-boat-signers-"));
	try {
		const signers = path.join(directory, "allowed_signers");
		await writeFile(signers, `pi-boat ${await sshPublicKey(root)}\n`);
		await git(root, ["-c", `gpg.ssh.allowedSignersFile=${signers}`, "verify-commit", id]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** Why `made` does not stand for the VM commit `original` on top of `parent`. */
async function mismatch(
	root: string,
	made: string,
	original: VmCommit,
	parent: string,
	signing: Signing,
): Promise<string | undefined> {
	const commit = await readCommit(root, made).catch(() => undefined);
	if (!commit) return "it is not in the repository";
	if (commit.tree !== original.tree) return "it has other files";
	if (commit.parents.length !== 1 || commit.parents[0] !== parent) return "it has another parent";
	if (!commit.message.equals(original.message)) return "it has another message";
	if (commit.authorDate !== original.authorDate) return "it has another author date";
	if (!signing.sign) return undefined;
	if (!commit.signed) return "it is not signed";
	return verifySignature(root, made, signing).then(
		() => undefined,
		(error: Error) => `its signature can't be verified (${error.message})`,
	);
}

/**
 * The range on top of `base` as commits of the host: message bytes, files and author date of the VM's commits, the
 * host's identity and signature. `known` are commits made before, which are used again when they still match.
 * Nothing refers to the new commits yet.
 */
export async function recreate(
	root: string,
	range: readonly VmCommit[],
	base: string,
	known: Record<string, string>,
	signing: Signing,
): Promise<{ tip: string; map: Record<string, string> }> {
	const map: Record<string, string> = {};
	let parent = base;
	for (const original of range) {
		let made = known[original.id];
		if (made === undefined || (await mismatch(root, made, original, parent, signing)) !== undefined) {
			const args = ["-c", "i18n.commitEncoding=utf-8", "commit-tree", original.tree, "-p", parent];
			made = (
				await git(root, [...args, signing.sign ? "-S" : "--no-gpg-sign"], {
					input: original.message,
					env: { GIT_AUTHOR_DATE: `@${original.authorDate}`, GIT_COMMITTER_DATE: undefined },
					timeoutMs: SIGNING_TIMEOUT_MS,
				}).catch((error: Error) => {
					throw new DeliveryError(`Commit ${original.id.slice(0, 12)} could not be created, nothing was delivered: ${error.message}`);
				})
			).trim();
			const why = await mismatch(root, made, original, parent, signing);
			if (why) throw new DeliveryError(`The commit created for ${original.id.slice(0, 12)} is wrong, nothing was delivered: ${why}`);
		}
		map[original.id] = made;
		parent = made;
	}
	return { tip: parent, map };
}

/** Which host commit stands for which VM commit, per VM and base, in the git directory. */
type DeliveryMap = Record<string, Record<string, string>>;

async function mapFile(root: string, vmId: string): Promise<string> {
	const common = (await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).replace(/\n$/, "");
	return path.join(common, "pi-boat", `${vmId}.json`);
}

async function readMaps(root: string, vmId: string): Promise<DeliveryMap> {
	const text = await readFile(await mapFile(root, vmId), "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return "{}";
		throw error;
	});
	return JSON.parse(text) as DeliveryMap;
}

export async function readMap(root: string, vmId: string, base: string): Promise<Record<string, string>> {
	return (await readMaps(root, vmId))[base] ?? {};
}

export async function writeMap(root: string, vmId: string, base: string, map: Record<string, string>): Promise<void> {
	const file = await mapFile(root, vmId);
	const maps = await readMaps(root, vmId);
	await mkdir(path.dirname(file), { recursive: true });
	await writeFile(`${file}.tmp`, `${JSON.stringify({ ...maps, [base]: map }, null, "\t")}\n`);
	await rename(`${file}.tmp`, file);
}

export async function removeMap(root: string, vmId: string): Promise<void> {
	await rm(await mapFile(root, vmId), { force: true });
}

/** The host commit that was delivered for the VM commit `id`, when it has the same files. */
export async function deliveredAs(root: string, vmId: string, id: string): Promise<string | undefined> {
	for (const map of Object.values(await readMaps(root, vmId))) {
		const made = map[id];
		if (made === undefined || !OBJECT_ID.test(made)) continue;
		const tree = (commit: string) => git(root, ["rev-parse", "--verify", "-q", `${commit}^{tree}`]).catch(() => undefined);
		const files = await tree(id);
		if (files !== undefined && files === (await tree(made))) return made;
	}
	return undefined;
}

/** The commits the VM has beyond `base` that no branch or tag of the user holds, as they are or delivered. */
export async function undelivered(root: string, vmId: string, base: string, tip: string): Promise<string[]> {
	if (await isAncestor(root, tip, base)) return [];
	const ids = (await git(root, ["rev-list", `${base}..${tip}`, "--not", "--branches", "--tags", "--remotes"])).split("\n").filter(Boolean);
	const open: string[] = [];
	for (const id of ids) {
		const made = await deliveredAs(root, vmId, id);
		const holders = ["for-each-ref", "--count=1", `--contains=${made}`, "refs/heads", "refs/tags", "refs/remotes"];
		if (made !== undefined && (await git(root, holders).catch(() => "")) !== "") continue;
		const subject = (await git(root, ["log", "-1", "--format=%s", id])).trim();
		open.push(`${id.slice(0, 12)} ${printable(subject)}`);
	}
	return open;
}

/** The commits of the VM that are safe on the host and still wait for delivery, also when the VM is gone. */
export async function collectedUndelivered({ repoPath, vmId, baseCommit }: { repoPath: string; vmId: string; baseCommit: string }): Promise<string[]> {
	const tip = await git(repoPath, ["rev-parse", "--verify", "-q", tipRef(vmId)]).then(
		(out) => out.trim(),
		() => undefined,
	);
	return tip === undefined ? [] : undelivered(repoPath, vmId, baseCommit, tip);
}

export const deliveryBranch = (branch: string) => `boat/${branch}`;

/** Point `boat/<branch>` at the delivery, unless that would drop commits of the user. */
export async function setDeliveryBranch(root: string, branch: string, tip: string): Promise<void> {
	const name = deliveryBranch(branch);
	const ref = `refs/heads/${name}`;
	const current = await git(root, ["rev-parse", "--verify", "-q", ref]).then(
		(out) => out.trim(),
		() => undefined,
	);
	if (current === tip) return;
	if (current !== undefined) {
		if (!(await isAncestor(root, current, tip)) && !(await isAncestor(root, current, "HEAD"))) {
			throw new DeliveryError(
				`${name} has commits that are neither part of this delivery nor of your checkout. Merge, rename or delete ` +
					"that branch, then deliver again.",
			);
		}
		if ((await git(root, ["for-each-ref", "--format=%(worktreepath)", ref])).trim() !== "") {
			throw new DeliveryError(`${name} is checked out; switch to another branch, then deliver again`);
		}
	}
	await git(root, ["update-ref", "--no-deref", ref, tip, current ?? ""]);
}

export const headContains = (root: string, id: string) => succeeds(root, ["merge-base", "--is-ancestor", id, "HEAD"]);

/** Why the current branch is not fast-forwarded to the delivery. */
export async function fastForwardBlocker(root: string, branch: string, tip: string): Promise<string | undefined> {
	const current = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
		(out) => out.replace(/\n$/, ""),
		() => undefined,
	);
	if (current !== branch) return `your checkout is not on ${branch}`;
	if ((await git(root, ["status", "--porcelain", "-z"])) !== "") return "your checkout has uncommitted changes";
	if (!(await isAncestor(root, "HEAD", tip))) return `${branch} has commits that the VM does not have`;
	return undefined;
}

export async function fastForward(root: string, tip: string): Promise<void> {
	await git(root, ["merge", "--ff-only", "--quiet", tip]);
}
