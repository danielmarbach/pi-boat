// The commits of the VM's branch: out to the host, and back once they were delivered.
import { randomBytes } from "node:crypto";
import { mkdtemp, open, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeliveryError, importBundle, tipRef } from "./commits.ts";
import type { VmLink } from "./link.ts";
import { git, isAncestor, OBJECT_ID } from "./repo.ts";

const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
const CHUNK = 512 * 1024;

const COLLECT = `set -e
tip=$(git -C "$1" rev-parse -q --verify "refs/heads/$2") || { echo missing; exit 0; }
echo "$tip"
git -C "$1" merge-base --is-ancestor "$tip" "$3" && { echo none; exit 0; }
git -C "$1" bundle create -q "$4" "$3..refs/heads/$2"
echo bundle`;

const ADOPT = `set -e
git -C "$1" fetch -q --no-tags -- "$2" "+$3:refs/boat/incoming"
[ "$(git -C "$1" rev-parse refs/boat/incoming)" = "$5" ]
[ "$(git -C "$1" rev-parse "$5^{tree}")" = "$(git -C "$1" rev-parse "$6^{tree}")" ]
git -C "$1" update-ref "refs/heads/$4" "$5" "$6"
git -C "$1" update-ref -d refs/boat/incoming`;

export interface VmBranch {
	repoPath: string;
	vmId: string;
	branch: string;
	/** The last host commit that was uploaded or adopted. */
	baseCommit: string;
}

const temporaryInVm = async (link: VmLink, signal?: AbortSignal) =>
	`${await link.home(signal)}/.pi-boat/transfer-${randomBytes(8).toString("hex")}.bundle`;

async function download(link: VmLink, from: string, to: string, signal?: AbortSignal): Promise<void> {
	const source = await link.openFile(from, signal);
	try {
		if (source.size > MAX_BUNDLE_BYTES) {
			throw new DeliveryError(`The VM's new commits are over ${MAX_BUNDLE_BYTES / 1024 / 1024} MB; they were not collected`);
		}
		const target = await open(to, "wx", 0o600);
		try {
			for (let offset = 0; offset < source.size; ) {
				signal?.throwIfAborted();
				const chunk = await source.read(offset, Math.min(CHUNK, source.size - offset));
				if (chunk.length === 0) throw new DeliveryError("The bundle of the VM's commits is incomplete");
				await target.write(chunk);
				offset += chunk.length;
			}
		} finally {
			await target.close();
		}
	} finally {
		source.close();
	}
}

/**
 * Bring the commits of the VM's branch into the host repository, as `refs/boat/<vm>/tip`; no other ref of the
 * repository changes. Returns the commit the VM's branch is at.
 */
export async function collect(link: VmLink, vm: VmBranch, signal?: AbortSignal): Promise<string> {
	const { repoPath: root, vmId, branch, baseCommit } = vm;
	const remote = await temporaryInVm(link, signal);
	const directory = await mkdtemp(path.join(tmpdir(), "pi-boat-collect-"));
	try {
		const [tip = "", kind] = (await link.script(COLLECT, [root, branch, baseCommit, remote], signal)).split("\n");
		if (tip === "missing") throw new DeliveryError(`The VM's checkout has no branch ${branch} any more`);
		if (!OBJECT_ID.test(tip)) throw new DeliveryError("The VM reported no valid commit id for its branch");
		if (kind === "bundle") {
			const bundle = path.join(directory, "commits.bundle");
			await download(link, remote, bundle, signal);
			await importBundle(root, bundle, { branch, tip, vmId }, signal);
		} else {
			// Nothing was sent, which is only right for a commit the host already has in the base.
			if (!(await isAncestor(root, tip, baseCommit))) {
				throw new DeliveryError(`The VM reported commit ${tip.slice(0, 12)} for its branch but did not send it`);
			}
			await git(root, ["update-ref", "--no-deref", tipRef(vmId), tip]);
		}
		return tip;
	} finally {
		await rm(directory, { recursive: true, force: true });
		await link.run(["rm", "-f", "--", remote]).catch(() => {});
	}
}

/**
 * Move the VM's branch from the VM commit `from` to `to`, the host's delivery of it. Both have the same files, so
 * the VM's index and working files, and what is not committed there, stay as they are.
 */
export async function adoptDelivered(
	link: VmLink,
	vm: Pick<VmBranch, "repoPath" | "vmId" | "branch">,
	from: string,
	to: string,
	signal?: AbortSignal,
): Promise<void> {
	const { repoPath: root, vmId, branch } = vm;
	const ref = `refs/boat/${vmId}/upload`;
	const remote = await temporaryInVm(link, signal);
	const directory = await mkdtemp(path.join(tmpdir(), "pi-boat-adopt-"));
	try {
		const bundle = path.join(directory, "delivered.bundle");
		await git(root, ["update-ref", "--no-deref", ref, to]);
		await git(root, ["bundle", "create", "--quiet", bundle, ref, `^${from}`], { signal });
		await link.writeFile(remote, await readFile(bundle), signal);
		await link.script(ADOPT, [root, remote, ref, branch, to, from], signal);
	} finally {
		await git(root, ["update-ref", "-d", ref]).catch(() => {});
		await rm(directory, { recursive: true, force: true });
		await link.run(["rm", "-f", "--", remote]).catch(() => {});
	}
}
