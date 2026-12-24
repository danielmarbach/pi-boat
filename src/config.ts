import { readFile } from "node:fs/promises";
import path from "node:path";

export const MACHINE_TYPES = ["small", "default", "large", "xlarge"] as const;
export type MachineType = (typeof MACHINE_TYPES)[number];

export interface BoatConfig {
	machine: MachineType;
	leaseMinutes: number;
	maxRoundTripMs: number;
	/** Setup script, relative to the repository; only the project can name one. */
	setup: string | undefined;
	/** Globs of skills whose folders are uploaded. */
	skills: string[];
	/** Globs of tools that are blocked. */
	exclude: string[];
}

export const DEFAULT_EXCLUDE = ["ctx_execute", "ctx_batch", "ctx_index", "ctx_upgrade"];

// The lease is renewed every 10 minutes, so it has to outlast that; 43200 minutes is boat's maximum.
const MIN_LEASE_MINUTES = 15;
const MAX_LEASE_MINUTES = 43_200;

// A project's entries are shown in the approval dialog before anything is approved.
const NAME_PATTERN = /^[A-Za-z0-9_.:*-]+$/;

export class ConfigError extends Error {
	override name = "ConfigError";
}

type ConfigFile = Partial<BoatConfig>;

export function parseConfig(text: string, file: string, scope: "user" | "project"): ConfigFile {
	const fail = (problem: string): never => {
		throw new ConfigError(`${file}: ${problem}`);
	};
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		fail(`not valid JSON (${(error as Error).message})`);
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) fail("expected a JSON object");

	const names = (key: string, value: unknown): string[] => {
		if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && NAME_PATTERN.test(item))) {
			return fail(`"${key}" must be an array of names made of letters, digits, "_", ".", ":", "-" and "*"`);
		}
		return value as string[];
	};

	const config: ConfigFile = {};
	for (const [key, value] of Object.entries(data as object)) {
		switch (key) {
			case "machine":
				config.machine =
					MACHINE_TYPES.find((type) => type === value) ?? fail(`"machine" must be one of ${MACHINE_TYPES.join(", ")}`);
				break;
			case "leaseMinutes":
				if (!Number.isInteger(value) || (value as number) < MIN_LEASE_MINUTES || (value as number) > MAX_LEASE_MINUTES) {
					fail(`"leaseMinutes" must be a whole number from ${MIN_LEASE_MINUTES} to ${MAX_LEASE_MINUTES}`);
				}
				config.leaseMinutes = value as number;
				break;
			case "maxRoundTripMs":
				if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
					fail(`"maxRoundTripMs" must be a positive number`);
				}
				config.maxRoundTripMs = value as number;
				break;
			case "setup": {
				if (scope === "user") fail(`"setup" is only allowed in the project's .pi/boat.json`);
				if (typeof value !== "string" || !isInsideRepository(value)) {
					fail(`"setup" must be a relative path inside the repository`);
				}
				config.setup = value as string;
				break;
			}
			case "skills":
			case "exclude":
				config[key] = names(key, value);
				break;
			default:
				fail(`unknown key "${key}"`);
		}
	}
	return config;
}

function isInsideRepository(file: string): boolean {
	if (file === "" || file.startsWith("-") || /\p{Cc}/u.test(file) || path.posix.isAbsolute(file)) return false;
	const normalized = path.posix.normalize(file);
	return normalized !== "." && normalized !== ".." && !normalized.startsWith("../");
}

/** What a project may ask for, but only an approval of the user grants: it spends money or uploads their files. */
const PROJECT_REQUESTS = ["skills", "machine", "leaseMinutes", "maxRoundTripMs"] as const;

export interface LoadedConfig {
	/** With everything the project asks for. */
	config: BoatConfig;
	/** As it applies when nobody approved what the project asks for. */
	unapproved: BoatConfig;
	/** The keys of the project's requests that `unapproved` leaves out. */
	requested: string[];
}

/** `<agentDir>/boat.json` and, only for a trusted project, `.pi/boat.json`, which wins for single values. */
export async function loadConfig(options: {
	repoRoot: string;
	agentDir: string;
	projectTrusted: boolean;
}): Promise<LoadedConfig> {
	const user = await readConfig(path.join(options.agentDir, "boat.json"), "user");
	const project = options.projectTrusted
		? await readConfig(path.join(options.repoRoot, ".pi", "boat.json"), "project")
		: {};
	const config = mergeConfig(user, project);
	// The setup script runs in the VM, and blocking more tools takes nothing from the user.
	const { setup, exclude } = project;
	const unapproved = mergeConfig(user, { ...(setup === undefined ? {} : { setup }), ...(exclude ? { exclude } : {}) });
	const requested = PROJECT_REQUESTS.filter((key) => JSON.stringify(config[key]) !== JSON.stringify(unapproved[key]));
	return { config, unapproved, requested };
}

function mergeConfig(user: ConfigFile, project: ConfigFile): BoatConfig {
	const union = (...lists: (string[] | undefined)[]) => [...new Set(lists.flatMap((list) => list ?? []))];
	return {
		machine: project.machine ?? user.machine ?? "default",
		leaseMinutes: project.leaseMinutes ?? user.leaseMinutes ?? 120,
		maxRoundTripMs: project.maxRoundTripMs ?? user.maxRoundTripMs ?? 60,
		setup: project.setup,
		skills: union(user.skills, project.skills),
		exclude: union(DEFAULT_EXCLUDE, user.exclude, project.exclude),
	};
}

async function readConfig(file: string, scope: "user" | "project"): Promise<ConfigFile> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new ConfigError(`${file}: cannot be read (${(error as Error).message})`);
	}
	return parseConfig(text, file, scope);
}

/** Whole-name match against patterns in which `*` stands for any text. */
export function matchesGlob(patterns: readonly string[], name: string): boolean {
	return patterns.some((pattern) => {
		const source = pattern
			.split("*")
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join(".*");
		return new RegExp(`^${source}$`, "s").test(name);
	});
}
