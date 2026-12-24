import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import type {
	EditOperations,
	FindOperations,
	LsOperations,
	ReadOperations,
	WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type { VmFile, VmLink } from "./link.ts";
import { isInside } from "./repo.ts";

const CHUNK = 512 * 1024;

/** A skill pi loaded: its document is the only host file the tools may read. */
export interface LoadedSkill {
	name: string;
	filePath: string;
	baseDir: string;
}

async function readSkillFile(file: string): Promise<Buffer> {
	const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		if (!(await handle.stat()).isFile()) throw new Error(`Not a regular file: ${file}`);
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

interface Loaded {
	head: Buffer;
	/** Present when `head` is not the whole file. */
	rest: VmFile | undefined;
}

/** A file read in as few requests as possible, shared by the steps of one tool call. */
function loader(link: VmLink, hostFiles: ReadonlySet<string>, signal: AbortSignal | undefined) {
	const loaded = new Map<string, Promise<Loaded>>();
	const load = async (file: string): Promise<Loaded> => {
		if (hostFiles.has(file)) return { head: await readSkillFile(file), rest: undefined };
		const opened = await link.openFile(file, signal);
		const head = await opened.read(0, CHUNK);
		const whole = head.length < CHUNK && head.length >= opened.size;
		if (whole) opened.close();
		return { head, rest: whole ? undefined : opened };
	};
	return (file: string): Promise<Loaded> => {
		let found = loaded.get(file);
		if (!found) loaded.set(file, (found = load(file)));
		return found;
	};
}

async function* chunks({ head, rest }: Loaded): AsyncGenerator<Buffer> {
	yield head;
	if (!rest) return;
	try {
		for (let offset = head.length; ; ) {
			const chunk = await rest.read(offset, CHUNK);
			if (chunk.length === 0) return;
			offset += chunk.length;
			yield chunk;
		}
	} finally {
		rest.close();
	}
}

async function whole(loaded: Loaded): Promise<Buffer> {
	if (!loaded.rest) return loaded.head;
	const all: Buffer[] = [];
	for await (const chunk of chunks(loaded)) all.push(chunk);
	return Buffer.concat(all);
}

/** The image types pi shows, told by their first bytes. */
export function imageMimeType(head: Buffer): "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/bmp" | null {
	const ascii = (offset: number, text: string) => head.toString("latin1", offset, offset + text.length) === text;
	if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return head[3] === 0xf7 ? null : "image/jpeg";
	if (ascii(0, "\x89PNG\r\n\x1a\n")) return ascii(12, "IHDR") && !head.includes("acTL") ? "image/png" : null;
	if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
	if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
	// The reserved fields of a bitmap header are zero, unlike in text that happens to begin with "BM".
	if (ascii(0, "BM") && head.length >= 26 && head.readUInt32LE(6) === 0) return "image/bmp";
	return null;
}

export function readOperations(link: VmLink, skills: readonly LoadedSkill[], signal: AbortSignal | undefined): ReadOperations {
	const load = loader(link, new Set(skills.map((skill) => skill.filePath)), signal);
	const found = async (file: string) => {
		try {
			return await load(file);
		} catch (error) {
			const skill = skills.find((candidate) => isInside(candidate.baseDir, file));
			if ((error as { code?: string }).code !== "ENOENT" || !skill) throw error;
			const hint = `Not in the VM: ${file}. It belongs to the skill ${skill.name}, which is not uploaded: add it to "skills" in .pi/boat.json.`;
			throw Object.assign(new Error(hint), { code: "ENOENT" });
		}
	};
	return {
		access: async (file) => {
			await found(file);
		},
		detectImageMimeType: async (file) => imageMimeType((await found(file)).head),
		readFile: async (file) => whole(await found(file)),
		createReadStream: (file) =>
			(async function* () {
				yield* chunks(await found(file));
			})(),
	};
}

export function writeOperations(link: VmLink, signal: AbortSignal | undefined): WriteOperations {
	return {
		// Writing creates the missing folders.
		mkdir: async () => {},
		writeFile: (file, content) => link.writeFile(file, Buffer.from(content, "utf8"), signal),
	};
}

export function editOperations(link: VmLink, signal: AbortSignal | undefined): EditOperations {
	const load = loader(link, new Set(), signal);
	return {
		access: async (file) => {
			await load(file);
		},
		readFile: async (file) => whole(await load(file)),
		writeFile: (file, content) => link.writeFile(file, Buffer.from(content, "utf8"), signal),
	};
}

type Listing =
	| { kind: "dir"; entries: [string, boolean | null][] }
	| { kind: "file" | "missing" }
	| { kind?: undefined; error: string };

export function lsOperations(link: VmLink, signal: AbortSignal | undefined): LsOperations {
	const listings = new Map<string, Listing>();
	const directories = new Map<string, boolean | null>();
	const list = async (folder: string) => {
		let listing = listings.get(folder);
		if (!listing) {
			listing = await link.search<Listing>("ls", { path: folder }, signal);
			listings.set(folder, listing);
			if (listing.kind === "dir") {
				for (const [name, isDirectory] of listing.entries) directories.set(path.join(folder, name), isDirectory);
			}
		}
		if (listing.kind === undefined) throw new Error(listing.error);
		return listing;
	};
	return {
		exists: async (folder) => (await list(folder)).kind !== "missing",
		stat: async (file) => {
			const known = directories.get(file);
			if (known === null) throw new Error(`Cannot stat ${file}`);
			const isDirectory = known ?? (await list(file)).kind === "dir";
			return { isDirectory: () => isDirectory };
		},
		readdir: async (folder) => {
			const listing = await list(folder);
			return listing.kind === "dir" ? listing.entries.map(([name]) => name) : [];
		},
	};
}

export function findOperations(link: VmLink, signal: AbortSignal | undefined): FindOperations {
	return {
		exists: async (folder) => (await link.run(["test", "-e", folder], { signal })).exitCode === 0,
		glob: async (pattern, folder, { limit }) => {
			const found = await link.search<{ results: string[] } | { results?: undefined; error: string }>(
				"find",
				{ path: folder, pattern, limit },
				signal,
			);
			if (!found.results) throw new Error(found.error);
			return found.results;
		},
	};
}
