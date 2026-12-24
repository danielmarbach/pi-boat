// Commits made in a VM, on the host. Everything that comes from the VM is checked here before it is used.
import { isUtf8 } from "node:buffer";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { git, gitBytes, isAncestor, OBJECT_ID } from "./repo.ts";

export class DeliveryError extends Error {
	override name = "DeliveryError";
}

export interface VmCommit {
	id: string;
	tree: string;
	parents: string[];
	/** Seconds and time zone, as the commit object has them. */
	authorDate: string;
	/** Byte for byte. */
	message: Buffer;
	/** First line of the message, safe to show. */
	subject: string;
	/** The message goes on after its first line, which signing it vouches for too. */
	hasBody: boolean;
	signed: boolean;
}

/** The host ref that mirrors the VM's branch as it was last collected. */
export const tipRef = (vmId: string) => `refs/boat/${vmId}/tip`;

/** Text from the VM without what could steer a terminal or reorder the line. */
export function printable(text: string): string {
	return text.replace(
		/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
		(character) => `<U+${character.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}>`,
	);
}

export function parseCommit(id: string, raw: Buffer): VmCommit {
	const end = raw.indexOf("\n\n");
	const headers = raw.subarray(0, end < 0 ? raw.length : end).toString("latin1").split("\n");
	const message = end < 0 ? Buffer.alloc(0) : raw.subarray(end + 2);
	const values = (name: string) => headers.filter((line) => line.startsWith(`${name} `)).map((line) => line.slice(name.length + 1));
	const short = id.slice(0, 12);

	const encoding = values("encoding").find((value) => !/^utf-?8$/i.test(value));
	if (encoding !== undefined || !isUtf8(message)) {
		const what = encoding === undefined ? "a message that is not UTF-8" : `the encoding ${printable(encoding)}`;
		throw new DeliveryError(`Commit ${short} has ${what}; only UTF-8 commits are delivered`);
	}
	if (message.includes(0)) throw new DeliveryError(`Commit ${short} has a NUL byte in its message`);
	const tree = values("tree")[0];
	const author = /> (\d{1,12} [+-]\d{4})$/.exec(values("author")[0] ?? "")?.[1];
	if (!tree || !OBJECT_ID.test(tree) || !author) throw new DeliveryError(`Commit ${short} can't be read`);
	return {
		id,
		tree,
		parents: values("parent"),
		authorDate: author,
		message,
		subject: printable((message.toString("utf8").split("\n")[0] ?? "").replace(/\r$/, "")),
		hasBody: message.toString("utf8").replace(/^[^\n]*/, "").trim() !== "",
		signed: headers.some((line) => line.startsWith("gpgsig")),
	};
}

export async function readCommit(root: string, id: string): Promise<VmCommit> {
	return parseCommit(id, await gitBytes(root, ["cat-file", "commit", id]));
}

/**
 * Take the VM's bundle of its branch into the repository. It goes through a staging repository first, and the
 * repository then fetches from that one, checking every object.
 */
export async function importBundle(
	root: string,
	bundle: string,
	expected: { branch: string; tip: string; vmId: string },
	signal?: AbortSignal,
): Promise<void> {
	const { branch, tip, vmId } = expected;
	const heads = await git(root, ["bundle", "list-heads", bundle], { signal });
	if (heads !== `${tip} refs/heads/${branch}\n`) {
		throw new DeliveryError(`The VM sent a bundle that is not its branch ${branch} at ${tip.slice(0, 12)}; nothing was imported`);
	}
	const objects = path.join((await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).replace(/\n$/, ""), "objects");
	const format = (await git(root, ["rev-parse", "--show-object-format"])).trim();
	const staging = await mkdtemp(path.join(tmpdir(), "pi-boat-staging-"));
	const quiet = ["--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance"];
	try {
		await git(staging, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`], { signal });
		await mkdir(path.join(staging, "objects", "info"), { recursive: true });
		await writeFile(path.join(staging, "objects", "info", "alternates"), `${objects}\n`);
		await git(staging, ["fetch", ...quiet, bundle, `refs/heads/${branch}:refs/heads/incoming`], { signal });
		const checked = ["-c", "fetch.fsckObjects=true", "-c", "transfer.fsckObjects=true"];
		await git(root, [...checked, "fetch", ...quiet, staging, `+refs/heads/incoming:${tipRef(vmId)}`], { signal });
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

/**
 * The commits of the VM's branch beyond `base`, oldest first. Only a straight line of commits from `base` can be
 * delivered.
 */
export async function readRange(root: string, base: string, tip: string): Promise<VmCommit[]> {
	if (await isAncestor(root, tip, base)) return [];
	if (!(await isAncestor(root, base, tip))) {
		throw new DeliveryError(
			`The VM's branch does not descend from ${base.slice(0, 12)}, the commit that was uploaded: its history was ` +
				"rewritten or replaced. Delivery takes new commits on top of the uploaded one only.",
		);
	}
	const lines = (await git(root, ["rev-list", "--topo-order", "--reverse", "--parents", `${base}..${tip}`])).split("\n");
	const commits = lines.filter(Boolean).map((line) => line.split(" "));
	const merge = commits.find((ids) => ids.length > 2);
	if (merge) throw new DeliveryError(`Commit ${merge[0]?.slice(0, 12)} is a merge; only a linear history is delivered`);
	const orphan = commits.find((ids) => ids.length < 2);
	if (orphan) throw new DeliveryError(`Commit ${orphan[0]?.slice(0, 12)} has no parent: an unrelated history is not delivered`);
	return Promise.all(commits.map((ids) => readCommit(root, ids[0] as string)));
}

/** Folders and files that can make this machine run something; the last two route files through git's filters. */
const RISKY = /(^|\/)(\.pi|\.github|\.githooks|\.husky|\.gitattributes|\.gitmodules)(\/|$)/i;

/** The files the commits touch that deserve a second look before they are checked out. */
export async function riskyPaths(root: string, base: string, tip: string): Promise<string[]> {
	// Every git call here sets the hooks path to /dev/null, which is not the user's value.
	const set = (await git(root, ["config", "--get-all", "core.hooksPath"])).split("\n").filter((value) => value && value !== "/dev/null");
	const hooks = (set.at(-1) ?? "").replace(/^\.\//, "").replace(/\/$/, "");
	const inHooks = (file: string) => hooks !== "" && `${file.toLowerCase()}/`.startsWith(`${hooks.toLowerCase()}/`);
	const out = await git(root, ["log", "--format=", "--name-only", "-z", "--no-renames", `${base}..${tip}`]);
	const files = out.split("\0").map((file) => file.replace(/^\n/, ""));
	return [...new Set(files.filter((file) => file !== "" && (RISKY.test(file) || inHooks(file))))].map(printable);
}

const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];

export async function diffStat(root: string, base: string, tip: string): Promise<string> {
	return printable(await git(root, [...DIFF, "--stat=100", base, tip]));
}

const DIFF_LIMIT = 200_000;

// Nothing of the user's config that would run a program, or show another author or less of a message.
const LOG = ["log", "--reverse", "--topo-order", "--format=fuller", "--encoding=UTF-8", "--no-color", "--no-decorate", "--no-notes", "--no-mailmap", "--no-show-signature"];

/** Every commit of the range with its complete message and its diff; only diffs are ever cut off. */
export async function commitsWithDiffs(root: string, base: string, tip: string): Promise<string> {
	const log = async (args: string[]) => printable(await git(root, [...LOG, ...args, `${base}..${tip}`]));
	const full = await log(["-p", "--no-ext-diff", "--no-textconv"]);
	if (full.length <= DIFF_LIMIT) return full;
	const cut = `[cut off; the messages above are complete, see all of it with: git log -p ${base}..${tip}]`;
	return `${await log([])}\n${full.slice(0, DIFF_LIMIT)}\n${cut}`;
}
