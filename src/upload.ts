import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { deliveredAs } from "./deliver.ts";
import { type VmLink, VmScriptError } from "./link.ts";
import { createBundle, isAncestor, isInside, OBJECT_ID, type Repo } from "./repo.ts";
import { adoptDelivered } from "./vm-commits.ts";

/** Make `$1` a folder the VM user owns; host paths such as /Users need root. */
const OWN_FOLDER = `set -e
mkdir -p -- "$1" 2>/dev/null || sudo -n mkdir -p -- "$1"
[ -w "$1" ] || sudo -n chown "$(id -u):$(id -g)" -- "$1"`;

const BRANCH_TIP = `[ -e "$1/.git" ] || { echo none; exit 0; }
git -C "$1" rev-parse -q --verify "refs/heads/$2" || echo missing`;

const CLONE = `set -e
[ -z "$(ls -A -- "$1")" ] || { echo "$1 already exists in the VM and is not pi-boat's checkout" >&2; exit 4; }
git clone -q --branch "$3" -- "$2" "$1"
git -C "$1" remote remove origin
git -C "$1" config user.name pi-boat
git -C "$1" config user.email pi-boat@localhost`;

const CANNOT_FAST_FORWARD = 3;

const FAST_FORWARD = `set -e
git -C "$1" fetch -q --no-tags -- "$2" "+refs/heads/$3:refs/boat/incoming" '+refs/tags/*:refs/tags/*'
git -C "$1" merge-base --is-ancestor "refs/heads/$3" refs/boat/incoming || exit ${CANNOT_FAST_FORWARD}
if [ "$(git -C "$1" symbolic-ref -q HEAD)" = "refs/heads/$3" ]; then
	git -C "$1" merge -q --ff-only refs/boat/incoming
else
	git -C "$1" update-ref "refs/heads/$3" refs/boat/incoming
fi
git -C "$1" update-ref -d refs/boat/incoming`;

export async function ownFolder(link: VmLink, folder: string, signal?: AbortSignal): Promise<void> {
	await link.script(OWN_FOLDER, [folder], signal);
}

/**
 * Bring the VM's checkout up to the host's branch: a clone the first time, later only a fast-forward.
 * `uploaded` is the commit of the previous upload to this VM. Returns the host commit the VM's work now starts
 * from: what it has beyond that one was made in the VM.
 */
export async function uploadCode(link: VmLink, repo: Repo, uploaded: string | undefined, signal: AbortSignal): Promise<string> {
	await ownFolder(link, repo.root, signal);
	let tip = (await link.script(BRANCH_TIP, [repo.root, repo.branch], signal)).trim();
	if (tip !== "none") {
		if (!OBJECT_ID.test(tip)) {
			throw new Error(`The VM's checkout of ${repo.root} has no branch ${repo.branch}; it can't be updated`);
		}
		// The VM's commits were delivered and the user's branch has them: the VM's branch moves on to the delivery.
		const delivered = await deliveredAs(repo.root, link.vmId, tip);
		if (delivered !== undefined && (await isAncestor(repo.root, delivered, repo.head))) {
			await adoptDelivered(link, { repoPath: repo.root, vmId: link.vmId, branch: repo.branch }, tip, delivered, signal);
			tip = delivered;
			uploaded = undefined;
		}
		// The host has nothing the VM lacks: it did not move, or the VM is ahead of it.
		if (tip === repo.head || uploaded === repo.head) return repo.head;
		if (await isAncestor(repo.root, repo.head, tip)) {
			// After the user's branch was reset to an older commit, the VM's work still starts from the uploaded one.
			return uploaded !== undefined && (await isAncestor(repo.root, repo.head, uploaded)) ? uploaded : repo.head;
		}
		if (!(await isAncestor(repo.root, tip, repo.head))) throw diverged(repo);
	}

	const directory = await mkdtemp(path.join(tmpdir(), "pi-boat-bundle-"));
	const remote = `${await link.home(signal)}/.pi-boat/upload-${randomBytes(8).toString("hex")}.bundle`;
	try {
		const bundle = path.join(directory, "code.bundle");
		await createBundle(repo.root, bundle, repo.branch, tip === "none" ? undefined : tip, signal);
		await link.writeFile(remote, await readFile(bundle), signal);
		try {
			await link.script(tip === "none" ? CLONE : FAST_FORWARD, [repo.root, remote, repo.branch], signal);
		} catch (error) {
			if (!(error instanceof VmScriptError) || tip === "none") throw error;
			if (error.exitCode === CANNOT_FAST_FORWARD) throw diverged(repo);
			throw new Error(`The new commits can't be applied in the VM, its checkout may have changes: ${error.message}`);
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
		await link.run(["rm", "-f", "--", remote]).catch(() => {});
	}
	return repo.head;
}

const diverged = (repo: Repo) =>
	new Error(
		`The branch ${repo.branch} in the VM can't be fast-forwarded to yours: both have new commits, or yours was rewritten. ` +
			`Nothing was uploaded. /boat deliver brings the VM's commits to boat/${repo.branch}: merge that into ` +
			`${repo.branch} and run /boat retry. Or remove the VM with /boat rm.`,
	);

export interface SkillRef {
	name: string;
	filePath: string;
}

interface SkillFile {
	source: string;
	target: string;
	executable: boolean;
	size: number;
	/** Of the content, so that an approval covers what the file holds. */
	sha256: string;
}

export interface SkillUpload {
	name: string;
	/** The folder that is created in the VM, at the same path as on the host. */
	folder: string;
	files: SkillFile[];
	skipped: string[];
}

const digest = (content: Buffer) => createHash("sha256").update(content).digest("hex");

/** The path was resolved; a link put there since is not followed. */
async function readRegular(file: string): Promise<Buffer> {
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!(await handle.stat()).isFile()) throw new Error(`Not a regular file any more: ${file}`);
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

/** What of a skill goes to the VM: its folder, or only the file for a skill that is a single Markdown file. */
export async function planSkillUpload(skill: SkillRef, context: { repoRoot: string; agentDir: string }): Promise<SkillUpload> {
	const folder = path.dirname(skill.filePath);
	const upload: SkillUpload = { name: skill.name, folder, files: [], skipped: [] };
	const skip = (file: string, why: string) => upload.skipped.push(`${file}: ${why}`);
	if (isInside(context.repoRoot, folder)) {
		skip(folder, "part of the repository, commit it instead");
		return upload;
	}
	const add = async (source: string, target: string) => {
		const stats = await stat(source);
		if (!stats.isFile()) return skip(target, "not a regular file");
		const content = await readRegular(source);
		upload.files.push({ source, target, executable: (stats.mode & 0o111) !== 0, size: content.length, sha256: digest(content) });
	};
	if (path.basename(skill.filePath) !== "SKILL.md") {
		await add(await realpath(skill.filePath), skill.filePath);
		return upload;
	}

	const root = await realpath(folder);
	const mustNotContain = [homedir(), context.repoRoot, context.agentDir];
	if (mustNotContain.some((inner) => isInside(folder, inner) || isInside(root, inner))) {
		skip(folder, "too much to upload, it holds your home folder, the repository or pi's settings");
		return upload;
	}
	const seen = new Set<string>();
	const walk = async (from: string, to: string): Promise<void> => {
		if (seen.has(from)) return;
		seen.add(from);
		for (const entry of await readdir(from, { withFileTypes: true })) {
			if (entry.name === ".git") continue;
			let source = path.join(from, entry.name);
			const target = path.join(to, entry.name);
			if (entry.isSymbolicLink()) {
				const real = await realpath(source).catch(() => undefined);
				if (!real) {
					skip(target, "broken link");
					continue;
				}
				if (!isInside(root, real)) {
					skip(target, "a link out of the skill folder");
					continue;
				}
				source = real;
			}
			const stats = await stat(source);
			if (stats.isDirectory()) await walk(source, target);
			else await add(source, target);
		}
	};
	await walk(root, folder);
	upload.files.sort((a, b) => (a.target < b.target ? -1 : 1));
	return upload;
}

export async function uploadSkill(link: VmLink, skill: SkillUpload, signal: AbortSignal): Promise<void> {
	if (skill.files.length === 0) return;
	await ownFolder(link, skill.folder, signal);
	for (const file of skill.files) {
		const content = await readRegular(file.source);
		if (digest(content) !== file.sha256) throw new Error(`The skill file ${file.source} changed, /boat retry asks again`);
		await link.writeFile(file.target, content, signal);
	}
	const executables = skill.files.filter((file) => file.executable).map((file) => file.target);
	if (executables.length > 0) await link.script('chmod +x -- "$@"', executables, signal);
}
