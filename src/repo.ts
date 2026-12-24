import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface Repo {
	root: string;
	branch: string;
	head: string;
	/** `origin`, without any credentials in it. */
	remoteUrl: string | undefined;
	/** There are changes that are not committed, which are not uploaded. */
	dirty: boolean;
}

/** A full commit id, as anything that names a commit across the VM boundary has to be. */
export const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export class RepoError extends Error {
	override name = "RepoError";
}

/** Variables that would point git at another repository than the one asked for. */
const GIT_REDIRECTS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
];

export interface GitOptions {
	input?: string | Uint8Array;
	signal?: AbortSignal | undefined;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}

/** Run git on the host, argv only and without hooks; its output as bytes. */
export function gitBytes(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<Buffer> {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" };
	for (const name of GIT_REDIRECTS) delete env[name];
	Object.assign(env, options.env);
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args],
			{
				env,
				encoding: "buffer",
				maxBuffer: 64 * 1024 * 1024,
				timeout: options.timeoutMs ?? 0,
				...(options.signal ? { signal: options.signal } : {}),
			},
			(error, stdout, stderr) => {
				if (!error) return resolve(stdout);
				const why = stderr.toString("utf8").trim() || error.message;
				const verb = args.find((arg, index) => !arg.startsWith("-") && args[index - 1] !== "-c");
				reject(Object.assign(new RepoError(`git ${verb} failed: ${why}`), { code: error.code }));
			},
		);
		// git can exit without reading its input; its exit code says what happened.
		child.stdin?.on("error", () => {});
		child.stdin?.end(options.input ?? "");
	});
}

export const git = async (cwd: string, args: readonly string[], options: GitOptions = {}): Promise<string> =>
	(await gitBytes(cwd, args, options)).toString("utf8");

export const succeeds = (cwd: string, args: readonly string[]) =>
	git(cwd, args).then(
		() => true,
		() => false,
	);

export async function repoRoot(cwd: string): Promise<string | undefined> {
	return git(cwd, ["rev-parse", "--show-toplevel"]).then(
		(out) => out.replace(/\n$/, "") || undefined,
		() => undefined,
	);
}

/** Folders that do not survive a stop of the VM, or that this host throws away. */
function temporaryFolders(): string[] {
	const folders = ["/tmp", "/var/tmp", "/var/folders", "/dev/shm", "/run", tmpdir()];
	try {
		folders.push(realpathSync(tmpdir()));
	} catch {
		// A missing TMPDIR holds no checkout.
	}
	return folders.flatMap((folder) => [folder, path.join("/private", folder)]);
}

export const isInside = (folder: string, file: string) => {
	const relative = path.relative(folder, file);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

export async function inspectRepo(cwd: string): Promise<Repo> {
	if (process.platform === "win32") throw new RepoError("pi-boat does not support Windows hosts");
	const root = await repoRoot(cwd);
	if (!root) throw new RepoError(`Not a git repository: ${cwd}`);
	if (/[\n\r]/.test(root) || root === path.parse(root).root) throw new RepoError(`Cannot use the checkout path ${JSON.stringify(root)}`);
	if (!isInside(root, cwd)) {
		throw new RepoError(`pi runs in ${cwd}, which is not below the checkout's real path ${root}; start pi from there`);
	}
	if (temporaryFolders().some((folder) => isInside(folder, root))) {
		throw new RepoError(`The checkout is in a temporary folder, which the VM would lose when it stops: ${root}`);
	}
	const head = await git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]).then(
		(out) => out.trim(),
		() => {
			throw new RepoError(`The repository has no commit yet: ${root}`);
		},
	);
	const branch = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
		(out) => out.replace(/\n$/, ""),
		() => {
			throw new RepoError("HEAD is detached; check out a branch first");
		},
	);
	if ((await git(root, ["rev-parse", "--is-shallow-repository"])).trim() === "true") {
		throw new RepoError("The repository is a shallow clone; run `git fetch --unshallow` first");
	}
	const status = await git(root, ["status", "--porcelain", "-z"]);
	return { root, branch, head, remoteUrl: await remoteUrl(root), dirty: status !== "" };
}

async function remoteUrl(root: string): Promise<string | undefined> {
	const url = await git(root, ["remote", "get-url", "origin"]).then(
		(out) => out.trim(),
		() => undefined,
	);
	if (!url) return undefined;
	return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
}

/** A regular file as committed, not as it is on disk. */
export async function committedFile(root: string, commit: string, file: string): Promise<string | undefined> {
	const entry = await git(root, ["ls-tree", "-z", commit, "--", path.posix.normalize(file)]);
	const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
	return match ? git(root, ["cat-file", "blob", match[1] as string]) : undefined;
}

export const isAncestor = (root: string, ancestor: string, descendant: string) =>
	succeeds(root, ["merge-base", "--is-ancestor", ancestor, descendant]);

/** Write a bundle of the branch and the tags merged into it, without the history `exclude` already has. */
export async function createBundle(root: string, file: string, branch: string, exclude?: string, signal?: AbortSignal): Promise<void> {
	const tags = (await git(root, ["tag", "--merged", `refs/heads/${branch}`])).split("\n").filter(Boolean);
	const revisions = [`refs/heads/${branch}`, ...tags.map((tag) => `refs/tags/${tag}`), ...(exclude ? [`^${exclude}`] : [])];
	await git(root, ["bundle", "create", "--quiet", file, "--stdin"], { input: `${revisions.join("\n")}\n`, signal });
}
