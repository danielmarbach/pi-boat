// A host repository with its own git config and ssh signing key, and a second repository standing in for the VM's.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { VmLink } from "../../src/link.ts";

export interface GitSandbox {
	directory: string;
	config: string;
	key: string;
}

/** Point this process, and every git it starts, at a throwaway config and key: never at the machine's. */
export function isolateGit(): GitSandbox {
	const directory = mkdtempSync(path.join(tmpdir(), "pi-boat-test-git-"));
	const config = path.join(directory, "gitconfig");
	const key = path.join(directory, "signing-key");
	execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "pi-boat test", "-f", key]);
	writeFileSync(
		config,
		[
			"[user]",
			"\tname = Host User",
			"\temail = host@example.invalid",
			`\tsigningkey = ${key}`,
			"[gpg]",
			"\tformat = ssh",
			"[init]",
			"\tdefaultBranch = main",
			"",
		].join("\n"),
	);
	for (const name of Object.keys(process.env)) if (/^(GIT_|SSH_)/.test(name)) delete process.env[name];
	Object.assign(process.env, { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", HOME: directory });
	return { directory, config, key };
}

export function gitIn(repo: string, args: readonly string[], input?: string | Buffer): string {
	return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", input: input ?? "", stdio: ["pipe", "pipe", "pipe"] }).replace(
		/\n$/,
		"",
	);
}

export class Repos {
	readonly host: string;
	readonly vm: string;
	readonly vmHome: string;
	readonly base: string;
	readonly branch: string;

	constructor(sandbox: GitSandbox, branch = "main") {
		const directory = mkdtempSync(path.join(sandbox.directory, "repos-"));
		this.host = path.join(directory, "host");
		this.vm = path.join(directory, "vm");
		this.vmHome = path.join(directory, "vm-home");
		this.branch = branch;
		mkdirSync(path.join(this.vmHome, ".pi-boat"), { recursive: true });
		execFileSync("git", ["init", "-q", "-b", branch, this.host]);
		writeFileSync(path.join(this.host, "file.txt"), "base\n");
		gitIn(this.host, ["add", "file.txt"]);
		gitIn(this.host, ["commit", "-q", "-m", "base"]);
		this.base = gitIn(this.host, ["rev-parse", "HEAD"]);
		execFileSync("git", ["clone", "-q", "--branch", branch, this.host, this.vm], { stdio: "pipe" });
		gitIn(this.vm, ["config", "user.name", "pi-boat"]);
		gitIn(this.vm, ["config", "user.email", "pi-boat@localhost"]);
		gitIn(this.vm, ["config", "user.signingkey", ""]);
		gitIn(this.vm, ["remote", "remove", "origin"]);
	}

	/** Commit in the VM's repository. */
	work(files: Record<string, string>, message = "work", env: NodeJS.ProcessEnv = {}): string {
		for (const [file, content] of Object.entries(files)) {
			mkdirSync(path.dirname(path.join(this.vm, file)), { recursive: true });
			writeFileSync(path.join(this.vm, file), content);
			gitIn(this.vm, ["add", "-f", "--", file]);
		}
		execFileSync("git", ["-C", this.vm, "commit", "-q", "--allow-empty", "--cleanup=verbatim", "-F", "-"], {
			input: message,
			env: { ...process.env, ...env },
		});
		return this.vmTip();
	}

	/** Put a commit object, as written, on the VM's branch. */
	forge(lines: string[], message: Buffer | string, tree?: string, parent = this.vmTip()): string {
		const person = "A <a@example.invalid> 1700000000 +0130";
		const header = [`tree ${tree ?? gitIn(this.vm, ["rev-parse", `${parent}^{tree}`])}`, `parent ${parent}`];
		header.push(`author ${person}`, `committer ${person}`, ...lines);
		const raw = Buffer.concat([Buffer.from(`${header.join("\n")}\n\n`), Buffer.from(message)]);
		const id = gitIn(this.vm, ["hash-object", "-t", "commit", "-w", "--literally", "--stdin"], raw);
		gitIn(this.vm, ["update-ref", `refs/heads/${this.branch}`, id]);
		return id;
	}

	vmTip(): string {
		return gitIn(this.vm, ["rev-parse", `refs/heads/${this.branch}`]);
	}

	raw(id: string): Buffer {
		return execFileSync("git", ["-C", this.host, "cat-file", "commit", id]);
	}

	binding(baseCommit = this.base) {
		// The scripts run on this machine, so the "same path" of the VM is the VM repository's own.
		return { repoPath: this.host, vmId: "bx_test0001", branch: this.branch, baseCommit };
	}

	/** A connection that runs the VM's scripts here, against the VM repository. */
	link(): VmLink {
		const inVm = (value: string) => (value === this.host ? this.vm : value);
		const bash = (script: string, args: readonly string[]) =>
			execFileSync("bash", ["-c", script, "bash", ...args.map(inVm)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		return {
			home: async () => this.vmHome,
			script: async (script: string, args: readonly string[]) => bash(script, args),
			run: async (argv: readonly string[]) => {
				execFileSync(argv[0] as string, argv.slice(1));
				return { exitCode: 0, stdout: Buffer.alloc(0), stderr: "" };
			},
			openFile: async (file: string) => {
				const content = readFileSync(file);
				return { size: content.length, read: async (offset: number, length: number) => content.subarray(offset, offset + length), close: () => {} };
			},
			writeFile: async (file: string, content: Uint8Array) => writeFileSync(file, content),
		} as unknown as VmLink;
	}

	remove(): void {
		rmSync(path.dirname(this.host), { recursive: true, force: true });
	}
}
