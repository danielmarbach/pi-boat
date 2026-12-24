import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { VmContainer } from "../fixture/container.ts";
import { World } from "../fixture/world.ts";

// The needles come on stdin, so that the search does not find its own command line.
const SEARCH = `import json, os, stat, subprocess, sys
needles = [needle.encode() for needle in json.load(sys.stdin)]
found, errors = {}, []

def scan(where, data):
    for needle in needles:
        if needle in data:
            found.setdefault(needle.decode(), []).append(where)

def scan_file(where):
    try:
        mode = os.lstat(where).st_mode
        if stat.S_ISLNK(mode):
            scan(where, os.readlink(where).encode())
        elif stat.S_ISREG(mode):
            with open(where, "rb") as file:
                scan(where, file.read())
    except FileNotFoundError:
        pass
    except OSError as error:
        errors.append(str(error))

repositories = []
for root, folders, files in os.walk("/", onerror=lambda error: errors.append(str(error))):
    if root == "/":
        folders[:] = [folder for folder in folders if folder not in ("proc", "sys", "dev")]
    if ".git" in folders:
        repositories.append(root)
    for name in folders + files:
        scan(os.path.join(root, name), name.encode())
    for name in files:
        scan_file(os.path.join(root, name))

# Git objects are compressed on disk.
for repository in repositories:
    listed = subprocess.run(["git", "-c", "safe.directory=*", "-C", repository, "cat-file", "--batch-all-objects", "--batch"], capture_output=True)
    if listed.returncode:
        errors.append("git objects of %s: %s" % (repository, listed.stderr.decode()))
    scan("git objects of " + repository, listed.stdout)

for process in filter(str.isdigit, os.listdir("/proc")):
    for part in ("environ", "cmdline"):
        where = "/proc/%s/%s" % (process, part)
        try:
            with open(where, "rb") as file:
                scan(where, file.read())
        except (FileNotFoundError, ProcessLookupError):
            pass
        except OSError as error:
            errors.append(str(error))
print(json.dumps({"found": found, "errors": errors}))
`;

/** Where each needle turns up anywhere in the VM; a place that can't be read is a failure. */
function searchVm(container: VmContainer, needles: string[], user = "root"): Record<string, string[]> {
	// Privileged, or root in a container could not read the environment of other users' processes.
	const out = execFileSync("docker", ["exec", "-i", "--privileged", "-u", user, container.name, "python3", "-I", "-c", SEARCH], {
		input: JSON.stringify(needles),
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	const { found, errors } = JSON.parse(out) as { found: Record<string, string[]>; errors: string[] };
	assert.deepEqual(errors.slice(0, 5), [], "parts of the VM could not be searched");
	return found;
}

const canary = (name: string) => `canary-${name}-${randomBytes(8).toString("hex")}`;

describe("host secrets", () => {
	const absent = Object.fromEntries(
		["environment", "model-login", "mcp", "shell-prefix", "session", "unselected-skill", "other-branch", "other-tag", "uncommitted", "ssh-config", "settings", "remote-url"].map(
			(name) => [name, canary(name)],
		),
	) as Record<string, string>;
	const present = { skill: canary("selected-skill"), code: canary("committed"), process: canary("process") };
	let world: World;

	before(async () => {
		world = await World.start({
			config: { skills: ["picked"] },
			files: { "committed.txt": `${present.code}\n` },
			settings: { shellCommandPrefix: `export PREFIX_SECRET=${absent["shell-prefix"]}`, unrelated: absent.settings },
		});
		world.env.HOST_SECRET = absent.environment;
		world.write(path.join(world.agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: absent["model-login"] } }));
		world.write(path.join(world.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { secret: { command: "/bin/false", env: { TOKEN: absent.mcp } } } }));
		world.write(path.join(world.env.HOME as string, ".ssh", "config"), `# ${absent["ssh-config"]}\n`);
		for (const [name, text] of [["picked", present.skill], ["unselected", absent["unselected-skill"]]]) {
			world.write(path.join(world.agentDir, "skills", name as string, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n${text}\n`);
		}
		world.git("switch", "-q", "-c", "other");
		world.commit({ "other.txt": `${absent["other-branch"]}\n` });
		world.git("tag", "-a", "-m", `${absent["other-tag"]}`, "unmerged");
		world.git("switch", "-q", "main");
		world.write("uncommitted.txt", `${absent.uncommitted}\n`);
		world.git("remote", "add", "origin", `https://user:${absent["remote-url"]}@example.invalid/repo.git`);
	});
	after(async () => {
		await world.close();
	});

	test("reach neither the VM's disk nor its processes", async () => {
		const pi = world.pi(["--boat", "--approve"]);
		const results = await pi.prompt(
			`${absent.session} <script>${JSON.stringify([
				["read", { path: path.join(world.agentDir, "skills", "unselected", "SKILL.md") }],
				["bash", { command: "env; cat /proc/self/environ" }],
				["grep", { pattern: "nothing-to-find" }],
			])}</script>`,
		);
		// The positive control of the read: the model does see this one.
		assert.match(results[0]?.text ?? "", new RegExp(absent["unselected-skill"] as string));
		await pi.bash("env; echo $PREFIX_SECRET");
		await pi.bash("env", true);
		assert.equal(pi.ui.filter((request) => JSON.stringify(request).includes(absent["remote-url"] as string)).length, 0);
		const { sessionFile } = (await pi.send({ type: "get_state" })) as { sessionFile: string };
		assert.match(world.read(sessionFile) ?? "", new RegExp(absent.session as string));

		const { container } = world.vm;
		execFileSync("docker", ["exec", "-d", "-e", `CONTROL=${present.process}`, container.name, "sleep", "300"]);
		// A line of the private part of pi-boat's own key; the lines before it are the same in every key or public.
		const privateKey = (world.read(path.join(world.agentDir, "boat", "key", "id_ed25519")) ?? "").trim().split("\n").at(-3) ?? "";
		assert.ok(privateKey.length > 60, privateKey);
		const found = searchVm(container, [...Object.values(absent), ...Object.values(present), privateKey]);
		assert.deepEqual(
			Object.keys(found).sort(),
			Object.values(present).sort(),
			JSON.stringify(found, null, 1),
		);
		assert.ok(found[present.process]?.some((where) => where.startsWith("/proc/")));
		assert.ok(found[present.code]?.some((where) => where.startsWith("git objects of ")));
		await pi.close();

		// As an ordinary user, other processes can't be read, and the search says so.
		assert.throws(() => searchVm(container, [present.code], "user"), /could not be searched/);
	});
});
