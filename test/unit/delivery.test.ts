import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { commitsWithDiffs, printable, readRange, riskyPaths, tipRef } from "../../src/commits.ts";
import {
	deliveredAs,
	fastForward,
	fastForwardBlocker,
	readMap,
	recreate,
	setDeliveryBranch,
	signingSetup,
	undelivered,
	writeMap,
} from "../../src/deliver.ts";
import { uploadCode } from "../../src/upload.ts";
import { adoptDelivered, collect } from "../../src/vm-commits.ts";
import type { VmLink } from "../../src/link.ts";
import { gitIn, type GitSandbox, isolateGit, Repos } from "../fixture/signing-repo.ts";

let sandbox: GitSandbox;
const repositories: Repos[] = [];

before(() => {
	sandbox = isolateGit();
});
after(() => {
	rmSync(sandbox.directory, { recursive: true, force: true });
});

const repos = (branch?: string) => {
	const made = new Repos(sandbox, branch);
	repositories.push(made);
	return made;
};

const vmId = "bx_test0001";

/** Collect and re-create, as `/boat deliver` does it, up to the delivery branch. */
async function deliver(r: Repos, base = r.base) {
	const tip = await collect(r.link(), r.binding(base));
	const range = await readRange(r.host, base, tip);
	const signing = await signingSetup(r.host);
	const made = await recreate(r.host, range, base, await readMap(r.host, vmId, base), signing);
	await writeMap(r.host, vmId, base, made.map);
	await setDeliveryBranch(r.host, r.branch, made.tip);
	return { ...made, vmTip: tip, range };
}

const hostRefs = (r: Repos) => gitIn(r.host, ["for-each-ref", "--format=%(refname) %(objectname)"]);

/** `git verify-commit` with a signers file of the test's own. */
function verify(r: Repos, id: string, key = sandbox.key): void {
	const signers = path.join(sandbox.directory, "signers");
	writeFileSync(signers, `someone ${readFileSync(`${key}.pub`, "utf8")}`);
	gitIn(r.host, ["-c", `gpg.ssh.allowedSignersFile=${signers}`, "verify-commit", id]);
}

describe("delivery", () => {
	test("signs the commits under the host identity and keeps files, message bytes and author dates", async () => {
		const r = repos();
		const odd = "subject  \r\n\r\n\tbody with trailing space \nümlaut ✓\n# not a comment\n\n\n";
		r.work({ "file.txt": "one\n" }, odd, { GIT_AUTHOR_DATE: "@1234567890 -0730", GIT_AUTHOR_NAME: "agent" });
		r.forge([], "no final newline");
		const { tip, range, vmTip } = await deliver(r);

		const made = gitIn(r.host, ["rev-list", "--reverse", `${r.base}..${tip}`]).split("\n");
		assert.equal(made.length, 2);
		for (const [index, id] of made.entries()) {
			const original = range[index] as (typeof range)[number];
			const raw = r.raw(id);
			assert.deepEqual(raw.subarray(raw.indexOf("\n\n") + 2), original.message);
			verify(r, id);
			assert.equal(gitIn(r.host, ["rev-parse", `${id}^{tree}`]), original.tree);
			assert.match(raw.toString(), /\nauthor Host User <host@example\.invalid> /);
			assert.match(raw.toString(), /\ncommitter Host User <host@example\.invalid> /);
			assert.match(raw.toString(), /\ngpgsig /);
		}
		assert.match(r.raw(made[0] as string).toString(), /\nauthor [^\n]+ 1234567890 -0730\n/);
		assert.equal(r.raw(made[1] as string).toString().endsWith("\n\nno final newline"), true);
		assert.equal(range[0]?.message.toString(), odd);

		assert.equal(gitIn(r.host, ["rev-parse", "refs/heads/boat/main"]), tip);
		assert.equal(gitIn(r.host, ["rev-parse", tipRef(vmId)]), vmTip);
		assert.equal(gitIn(r.host, ["rev-parse", "HEAD"]), r.base);
	});

	test("a repeated delivery uses the commits made before and adds only the new ones", async () => {
		const r = repos();
		r.work({ a: "a" });
		const first = await deliver(r);
		const again = await deliver(r);
		assert.equal(again.tip, first.tip);
		r.work({ b: "b" });
		const more = await deliver(r);
		assert.equal(gitIn(r.host, ["rev-parse", `${more.tip}^`]), first.tip);
		assert.equal(gitIn(r.host, ["rev-parse", "boat/main"]), more.tip);
	});

	test("does not reuse a mapped commit that no longer matches", async () => {
		const r = repos();
		const original = r.work({ a: "a" }, "real");
		await collect(r.link(), r.binding());
		const [commit] = await readRange(r.host, r.base, original);
		const signing = await signingSetup(r.host);
		const tree = gitIn(r.host, ["rev-parse", `${original}^{tree}`]);
		const forged = [
			gitIn(r.host, ["commit-tree", "-S", "-p", r.base, "-m", "other message", tree]),
			gitIn(r.host, ["commit-tree", "--no-gpg-sign", "-p", r.base, "-m", "real", tree]),
			gitIn(r.host, ["commit-tree", "-S", "-p", r.base, "-m", "real", `${r.base}^{tree}`]),
		];
		for (const known of forged) {
			const made = await recreate(r.host, commit ? [commit] : [], r.base, { [original]: known }, signing);
			assert.notEqual(made.tip, known);
			verify(r, made.tip);
		}
	});

	test("works with a branch name that a shell would choke on", async () => {
		const r = repos("it's/$(touch${IFS}pwned);x");
		r.work({ a: "a" });
		const { tip, vmTip } = await deliver(r);
		assert.equal(gitIn(r.host, ["rev-parse", `refs/heads/boat/${r.branch}`]), tip);
		await adoptDelivered(r.link(), r.binding(), vmTip, tip);
		assert.equal(r.vmTip(), tip);
		for (const folder of [r.host, r.vm, process.cwd()]) assert.equal(existsSync(path.join(folder, "pwned")), false);
	});

	test("without a signing setup commits are not signed; a failing signer delivers nothing", async () => {
		const r = repos();
		r.work({ a: "a" });
		const tip = await collect(r.link(), r.binding());
		const range = await readRange(r.host, r.base, tip);

		gitIn(r.host, ["config", "user.signingkey", path.join(sandbox.directory, "no-such-key")]);
		await assert.rejects(recreate(r.host, range, r.base, {}, await signingSetup(r.host)), /nothing was delivered/);
		gitIn(r.host, ["config", "--unset", "user.signingkey"]);

		// A signer that signs with another key than the configured one.
		const other = path.join(sandbox.directory, "other-key");
		if (!existsSync(other)) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", other]);
		const program = path.join(sandbox.directory, "wrong-signer");
		writeFileSync(
			program,
			`#!/usr/bin/env bash
args=("$@")
if [ "$2" = sign ]; then
	for i in "\${!args[@]}"; do [ "\${args[$i]}" = -f ] && args[$((i + 1))]='${other}'; done
fi
exec ssh-keygen "\${args[@]}"
`,
		);
		chmodSync(program, 0o755);
		gitIn(r.host, ["config", "gpg.ssh.program", program]);
		await assert.rejects(recreate(r.host, range, r.base, {}, await signingSetup(r.host)), /wrong.*signature can't be verified/s);
		assert.doesNotMatch(hostRefs(r), /refs\/heads\/boat\//);

		gitIn(r.host, ["config", "--unset", "gpg.ssh.program"]);
		const global = readFileSync(sandbox.config, "utf8");
		try {
			writeFileSync(sandbox.config, global.replace(/\tsigningkey = .*\n/, ""));
			const signing = await signingSetup(r.host);
			assert.equal(signing.sign, false);
			const made = await recreate(r.host, range, r.base, {}, signing);
			assert.doesNotMatch(r.raw(made.tip).toString(), /\ngpgsig /);
		} finally {
			writeFileSync(sandbox.config, global);
		}
	});

	test("signs on its own only when commit.gpgsign does not say no", async () => {
		const r = repos();
		const setup = async () => {
			const { sign, ask } = await signingSetup(r.host);
			return { sign, ask };
		};
		assert.deepEqual(await setup(), { sign: true, ask: false });
		gitIn(r.host, ["config", "commit.gpgsign", "false"]);
		assert.deepEqual(await setup(), { sign: false, ask: true });
	});

	test("refuses merges, rewritten histories and messages that are not UTF-8", async () => {
		const cases: [RegExp, (r: Repos) => void][] = [
			[
				/is a merge/,
				(r) => {
					gitIn(r.vm, ["checkout", "-q", "-b", "side"]);
					r.work({ s: "s" });
					gitIn(r.vm, ["checkout", "-q", "main"]);
					r.work({ a: "a" });
					gitIn(r.vm, ["merge", "-q", "--no-ff", "-m", "merge", "side"]);
				},
			],
			[
				/does not descend from/,
				(r) => {
					gitIn(r.vm, ["checkout", "-q", "--orphan", "unrelated"]);
					gitIn(r.vm, ["commit", "-q", "-m", "root"]);
					gitIn(r.vm, ["update-ref", "refs/heads/main", "HEAD"]);
				},
			],
			[/the encoding ISO-8859-1/, (r) => r.forge(["encoding ISO-8859-1"], "plain ascii\n")],
			[/a message that is not UTF-8/, (r) => r.forge([], Buffer.from([0x67, 0xfc, 0x0a]))],
		];
		for (const [refusal, work] of cases) {
			const r = repos();
			work(r);
			const tip = await collect(r.link(), r.binding());
			await assert.rejects(readRange(r.host, r.base, tip), refusal);
		}
	});

	test("imports nothing but the VM's branch at the commit it reported", async () => {
		const r = repos();
		r.work({ a: "a" });
		const real = r.link();
		/** A VM that lies in the answer of the collect script, or bundles something else. */
		const lying = (answer?: (out: string) => string, bundle?: (file: string) => void) =>
			({
				...real,
				script: async (script: string, args: readonly string[]) => {
					const out = await real.script(script, args);
					bundle?.(args[3] as string);
					return answer ? answer(out) : out;
				},
			}) as VmLink;
		gitIn(r.vm, ["tag", "extra"]);
		gitIn(r.vm, ["branch", "other"]);
		const cases: [RegExp, VmLink][] = [
			[/no valid commit id/, lying(() => "--upload-pack=touch pwned\nbundle\n")],
			[/no valid commit id/, lying(() => `${"a".repeat(39)}\nbundle\n`)],
			[/not its branch/, lying(() => `${"a".repeat(40)}\nbundle\n`)],
			[/reported commit .* but did not send it/, lying(() => `${"a".repeat(40)}\nnone\n`)],
			[/not its branch/, lying(undefined, (file) => gitIn(r.vm, ["bundle", "create", "-q", file, "other", `^${r.base}`]))],
			[/not its branch/, lying(undefined, (file) => gitIn(r.vm, ["bundle", "create", "-q", file, "main", "extra", `^${r.base}`]))],
		];
		const before = hostRefs(r);
		for (const [refusal, link] of cases) await assert.rejects(collect(link, r.binding()), refusal);
		assert.equal(hostRefs(r), before);
	});

	test("checks every object the VM sends", async () => {
		const r = repos();
		const blob = gitIn(r.vm, ["hash-object", "-w", "--stdin"], "[core]\n");
		const entry = Buffer.concat([Buffer.from("100644 .git\0"), Buffer.from(blob, "hex")]);
		const tree = gitIn(r.vm, ["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], entry);
		r.forge([], "bad tree\n", tree);
		await assert.rejects(collect(r.link(), r.binding()), /hasDotgit/);
		assert.doesNotMatch(hostRefs(r), /refs\/boat\//);
	});

	test("runs none of the VM's hooks or configuration on the host, and takes no tags", async () => {
		const r = repos();
		const marker = path.join(sandbox.directory, "hook-ran");
		mkdirSync(path.join(r.vm, ".git", "hooks"), { recursive: true });
		for (const hook of ["pre-commit", "post-merge", "reference-transaction"]) {
			writeFileSync(path.join(r.vm, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> '${marker}'\n`, { mode: 0o755 });
		}
		r.work({ a: "a" });
		rmSync(marker, { force: true });
		gitIn(r.vm, ["config", "core.fsmonitor", `touch '${marker}'`]);
		gitIn(r.vm, ["tag", "-a", "-m", "t", "v9"]);
		// A hook of the host repository, which delivery must not run either.
		writeFileSync(path.join(r.host, ".git", "hooks", "post-merge"), `#!/bin/sh\necho host >> '${marker}'\n`, { mode: 0o755 });
		const tip = await collect(r.link(), r.binding());
		const range = await readRange(r.host, r.base, tip);
		const made = await recreate(r.host, range, r.base, {}, await signingSetup(r.host));
		rmSync(marker, { force: true });
		await fastForward(r.host, made.tip);
		assert.equal(existsSync(marker), false);
		assert.equal(gitIn(r.host, ["tag"]), "");
		assert.doesNotMatch(gitIn(r.host, ["config", "--local", "--list"]), /fsmonitor/);
	});

	test("shows what a range does without passing on terminal control characters", () => {
		assert.equal(printable("a\u001b]0;title\u0007b‮c\r\n\t"), "a<U+001B>]0;title<U+0007>b<U+202E>c<U+000D>\n\t");
	});

	test("shows every message completely, whatever is cut off of the diffs, and says which have a body", async () => {
		const r = repos();
		r.work({ "one.txt": "one\n" }, "one\n\nReviewed-by: security\u001b]0;t\u0007\n");
		const view = async () => commitsWithDiffs(r.host, r.base, await collect(r.link(), r.binding()));
		assert.match(await view(), /\n {4}one\n {4}\n {4}Reviewed-by: security<U\+001B>\]0;t<U\+0007>\n[\s\S]*\n\+one\n/);

		r.work({ big: "line\n".repeat(50_000) }, "big\n");
		r.work({}, "last\n\nbeyond the cut\n");
		const tip = await collect(r.link(), r.binding());
		assert.deepEqual((await readRange(r.host, r.base, tip)).map((commit) => commit.hasBody), [true, false, true]);
		const cut = await view();
		assert.match(cut, /\n {4}last\n {4}\n {4}beyond the cut\n/);
		assert.match(cut, /cut off; the messages above are complete/);
		assert.doesNotMatch(cut, /\u001b/);
	});

	test("names files of the range that can make the host run something", async () => {
		const r = repos();
		gitIn(r.host, ["config", "core.hooksPath", "tools/hooks"]);
		r.work({ ".PI/settings.json": "{}", "sub/.github/workflows/x.yml": "", "tools/hooks/pre-push": "", "src/a": "", ".husky/x": "", "a/.gitattributes": "", ".gitmodules": "" });
		gitIn(r.vm, ["rm", "-q", ".husky/x"]);
		r.work({}, "removed again");
		const tip = await collect(r.link(), r.binding());
		assert.deepEqual((await riskyPaths(r.host, r.base, tip)).sort(), [
			".PI/settings.json",
			".gitmodules",
			".husky/x",
			"a/.gitattributes",
			"sub/.github/workflows/x.yml",
			"tools/hooks/pre-push",
		]);
	});
});

describe("the delivery branch and the checkout", () => {
	test("keeps commits of the user on boat/<branch>, and a checked out branch", async () => {
		const r = repos();
		r.work({ a: "a" });
		const first = await deliver(r);
		gitIn(r.host, ["checkout", "-q", "boat/main"]);
		r.work({ b: "b" });
		await assert.rejects(deliver(r), /boat\/main is checked out/);
		gitIn(r.host, ["commit", "-q", "--allow-empty", "-m", "mine"]);
		const mine = gitIn(r.host, ["rev-parse", "HEAD"]);
		gitIn(r.host, ["checkout", "-q", "main"]);
		await assert.rejects(deliver(r), /neither part of this delivery nor of your checkout/);
		assert.equal(gitIn(r.host, ["rev-parse", "boat/main"]), mine);
		gitIn(r.host, ["merge", "-q", "--ff-only", "boat/main"]);
		const next = await deliver(r);
		assert.equal(gitIn(r.host, ["rev-parse", "boat/main"]), next.tip);
		assert.equal(gitIn(r.host, ["rev-parse", `${next.tip}^`]), first.tip);
	});

	test("fast-forwards only a clean checkout of the branch that has nothing of its own", async () => {
		const r = repos();
		r.work({ a: "a" });
		const { tip } = await deliver(r);
		writeFileSync(path.join(r.host, "untracked"), "x");
		assert.match((await fastForwardBlocker(r.host, "main", tip)) ?? "", /uncommitted changes/);
		rmSync(path.join(r.host, "untracked"));
		gitIn(r.host, ["checkout", "-q", "-b", "elsewhere"]);
		assert.match((await fastForwardBlocker(r.host, "main", tip)) ?? "", /not on main/);
		gitIn(r.host, ["checkout", "-q", "main"]);
		assert.equal(await fastForwardBlocker(r.host, "main", tip), undefined);
		gitIn(r.host, ["commit", "-q", "--allow-empty", "-m", "mine"]);
		assert.match((await fastForwardBlocker(r.host, "main", tip)) ?? "", /commits that the VM does not have/);
	});

	test("counts commits as delivered only while a branch or tag holds the delivery", async () => {
		const r = repos();
		const original = r.work({ a: "a" }, "first subject");
		const vm = await collect(r.link(), r.binding());
		assert.deepEqual(await undelivered(r.host, vmId, r.base, vm), [`${original.slice(0, 12)} first subject`]);
		const { tip } = await deliver(r);
		assert.deepEqual(await undelivered(r.host, vmId, r.base, vm), []);
		assert.equal(await deliveredAs(r.host, vmId, original), tip);
		gitIn(r.host, ["branch", "-q", "-D", "boat/main"]);
		assert.equal((await undelivered(r.host, vmId, r.base, vm)).length, 1);
	});
});

describe("uploading to a VM that has work", () => {
	test("keeps the uploaded commit as the base when the user's branch was reset behind it", async () => {
		const r = repos();
		const upload = (uploaded: string) =>
			uploadCode(r.link(), { root: r.host, branch: "main", head: gitIn(r.host, ["rev-parse", "HEAD"]), remoteUrl: undefined, dirty: false }, uploaded, new AbortController().signal);
		writeFileSync(path.join(r.host, "host.txt"), "h\n");
		gitIn(r.host, ["add", "host.txt"]);
		gitIn(r.host, ["commit", "-q", "-m", "host"]);
		assert.equal(await upload(r.base), gitIn(r.host, ["rev-parse", "HEAD"]));
		const uploaded = r.vmTip();
		const work = r.work({ a: "a" });
		const vm = await collect(r.link(), r.binding(uploaded));
		assert.equal(vm, work);
		gitIn(r.host, ["reset", "-q", "--hard", r.base]);
		assert.equal(await upload(uploaded), uploaded);
		assert.deepEqual((await readRange(r.host, uploaded, work)).map((commit) => commit.id), [work]);
	});

	test("does not count commits the user has as waiting for delivery", async () => {
		const r = repos();
		r.work({ a: "a" });
		const vm = await collect(r.link(), r.binding());
		gitIn(r.host, ["merge", "-q", "--ff-only", vm]);
		assert.deepEqual(await undelivered(r.host, vmId, r.base, vm), []);
	});
});

describe("the VM's branch after a delivery", () => {
	test("moves to the delivered commit and keeps what is not committed; twice in a row", async () => {
		const r = repos();
		let base = r.base;
		for (const round of ["one", "two"]) {
			r.work({ [round]: `${round}\n` });
			writeFileSync(path.join(r.vm, "file.txt"), `uncommitted ${round}\n`);
			writeFileSync(path.join(r.vm, `untracked-${round}`), "new\n");
			gitIn(r.vm, ["add", "--", `untracked-${round}`]);
			const before = gitIn(r.vm, ["status", "--porcelain"]);
			const { tip, vmTip } = await deliver(r, base);
			await fastForward(r.host, tip);
			await adoptDelivered(r.link(), r.binding(base), vmTip, tip);
			assert.equal(r.vmTip(), tip);
			assert.equal(gitIn(r.vm, ["rev-parse", "HEAD"]), gitIn(r.host, ["rev-parse", "HEAD"]));
			assert.equal(gitIn(r.vm, ["status", "--porcelain"]), before);
			assert.equal(readFileSync(path.join(r.vm, "file.txt"), "utf8"), `uncommitted ${round}\n`);
			// What was staged is committed by the VM's next commit; start the next round clean.
			gitIn(r.vm, ["reset", "-q", "--hard"]);
			base = tip;
		}
		assert.equal(gitIn(r.host, ["rev-list", "--count", `${r.base}..HEAD`]), "2");
	});

	test("is not moved when it has gone on since it was collected", async () => {
		const r = repos();
		r.work({ a: "a" });
		const { tip, vmTip } = await deliver(r);
		const later = r.work({ b: "b" });
		await assert.rejects(adoptDelivered(r.link(), r.binding(), vmTip, tip));
		assert.equal(r.vmTip(), later);
	});
});
