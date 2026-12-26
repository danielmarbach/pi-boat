import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
	type BashOperations,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	formatSize,
	type GrepToolDetails,
	renderDiff,
	type ToolDefinition,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { printable } from "./commits.ts";
import type { VmLink } from "./link.ts";
import { editOperations, findOperations, type LoadedSkill, lsOperations, readOperations, writeOperations } from "./vm-operations.ts";

export interface ToolHost {
	/** The VM, waiting for it to be prepared; throws when boat reports it as stopped. */
	link(): Promise<VmLink>;
	/** What boat says when the VM is stopped by now. */
	stopped(): Promise<string | undefined>;
	/** The skills pi loaded for this session. */
	skills(): readonly LoadedSkill[];
	autoResizeImages(): boolean;
	status(text: string | undefined): void;
}

const LOG_DROPPED = "\n[pi-boat: the output passed the log's size limit, the rest was dropped]\n";
const TGREP_HINT =
	"\n[pi-boat: the command calls tgrep, which the VM does not have; an extension on your machine probably rewrote it. " +
	"Set PI_TGREP_DISABLED=1 when starting pi with --boat.]\n";

interface RunOptions {
	onData: (data: Buffer) => void;
	signal?: AbortSignal | undefined;
	timeout?: number | undefined;
}

/** `BashOperations.exec` as a job in the VM. The environment pi hands to operations is dropped. */
async function runCommand(host: ToolHost, command: string, cwd: string, options: RunOptions) {
	const link = await host.link();
	const result = await link.jobs.run({
		command: ["bash", "-c", command],
		cwd,
		onData: options.onData,
		onStatus: (status) => host.status(status === undefined ? `boat: ${link.vmId}` : `boat: ${status}`),
		...(options.signal ? { signal: options.signal } : {}),
		...(options.timeout === undefined ? {} : { timeoutSeconds: options.timeout }),
	});
	const stopped = await host.stopped();
	if (stopped !== undefined) {
		options.onData(Buffer.from(`\n[pi-boat: ${printable(stopped)}. It was stopped while this ran, so its work may be lost. Run /boat retry.]\n`));
	}
	if (result.truncated) options.onData(Buffer.from(LOG_DROPPED));
	if (result.exitCode === 127 && /(?:^|[\s;&|(`])tgrep\s/.test(command)) options.onData(Buffer.from(TGREP_HINT));
	return result;
}

const endOfRun = (result: Awaited<ReturnType<typeof runCommand>>, timeout: number | undefined) => {
	if (result.reason === "cancelled") throw new Error("aborted");
	if (result.reason === "timeout") throw new Error(`timeout:${timeout}`);
	return { exitCode: result.exitCode };
};

/** pi shows some errors as they are, and an error from the VM can carry what the VM said. */
const printableError = (error: unknown) => new Error(printable((error as Error).message), { cause: error });

/** Operations for `!` and `!!`: they run what the user typed, whatever pi put in front of it. */
export function userBashOperations(host: ToolHost, typed: string): BashOperations {
	return {
		exec: async (_prefixed, cwd, options) => {
			const result = await runCommand(host, typed, cwd, options).catch((error: unknown) => {
				throw printableError(error);
			});
			return endOfRun(result, options.timeout);
		},
	};
}

type BashResult = {
	content: { type: string; text?: string }[];
	details?: { fullOutputPath?: string } | undefined;
	structuredContent?: unknown;
};

/** pi saves long output to a host file; point at the log in the VM instead. */
function bashTool(host: ToolHost, cwd: string): ToolDefinition {
	const definition = createBashToolDefinition(cwd, { exposeSessionEnvironment: false });
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			const hostFiles = new Set<string>();
			let logPath: string | undefined;
			const inVm = (text: string) =>
				[...hostFiles].reduce((out, file) => out.replaceAll(file, logPath ?? "a log in the VM"), text);
			const rewrite = <T extends BashResult>(result: T): T => {
				const file = result.details?.fullOutputPath;
				if (file !== undefined) hostFiles.add(file);
				const structured = result.structuredContent as { full_output_path?: string } | undefined;
				return {
					...result,
					content: result.content.map((part) => (part.text === undefined ? part : { ...part, text: inVm(part.text) })),
					...(file === undefined ? {} : { details: { ...result.details, fullOutputPath: logPath } }),
					...(structured?.full_output_path === undefined
						? {}
						: { structuredContent: { ...structured, full_output_path: logPath } }),
				};
			};
			const operations: BashOperations = {
				exec: async (command, directory, options) => {
					const result = await runCommand(host, command, directory, options);
					logPath = result.logPath;
					return endOfRun(result, options.timeout);
				},
			};
			try {
				const result = await createBashToolDefinition(cwd, { operations, exposeSessionEnvironment: false }).execute(
					id,
					params as { command: string; timeout?: number },
					signal,
					// Also collects the host files when nobody listens for updates.
					(update) => {
						const rewritten = rewrite(update);
						onUpdate?.(rewritten);
					},
					ctx,
				);
				return rewrite(result);
			} catch (error) {
				throw new Error(inVm((error as Error).message), { cause: error });
			} finally {
				for (const file of hostFiles) await rm(file, { force: true });
			}
		},
	} as ToolDefinition;
}

/** A path as the model means it: `~` is the VM's home, except for a skill document named with the host's. */
export function vmPath(file: string, home: string, skills: readonly LoadedSkill[]): string {
	if (file !== "~" && !file.startsWith("~/")) return file;
	const onHost = path.join(homedir(), file.slice(1));
	return skills.some((skill) => skill.filePath === onHost) ? file : path.posix.join(home, file.slice(1));
}

interface GrepInput {
	pattern: string;
	path?: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	context?: number;
	limit?: number;
}

type GrepFound =
	| { missing: true }
	| { error: string }
	| { isDirectory: boolean; lines: [string, number, boolean, string][]; matches: number; limitReached: boolean };

const GREP_LIMIT = 100;

async function grep(link: VmLink, input: GrepInput, searchPath: string, signal: AbortSignal | undefined) {
	const limit = Math.max(1, Math.floor(input.limit ?? GREP_LIMIT));
	const context = input.context && input.context > 0 ? Math.min(Math.floor(input.context), Number.MAX_SAFE_INTEGER) : 0;
	const found = await link.search<GrepFound>("grep", { ...input, path: searchPath, limit, context }, signal);
	if ("missing" in found) throw new Error(`Path not found: ${searchPath}`);
	if ("error" in found) throw new Error(found.error);
	if (found.matches === 0) return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };

	let linesTruncated = false;
	const rows = found.lines.map(([file, number, isMatch, line]) => {
		const relative = found.isDirectory ? path.posix.relative(searchPath, path.posix.resolve(searchPath, file)) : "";
		const name = relative && !relative.startsWith("..") ? relative : path.posix.basename(file);
		const { text, wasTruncated } = truncateLine(line);
		linesTruncated ||= wasTruncated;
		return isMatch ? `${name}:${number}: ${text}` : `${name}-${number}- ${text}`;
	});
	const truncation = truncateHead(rows.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
	const details: GrepToolDetails = {};
	const notices: string[] = [];
	if (found.limitReached) {
		notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
		details.matchLimitReached = limit;
	}
	if (truncation.truncated) {
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
		details.truncation = truncation;
	}
	if (linesTruncated) {
		notices.push("Some lines truncated to 500 chars. Use read tool to see full lines");
		details.linesTruncated = true;
	}
	const output = notices.length > 0 ? `${truncation.content}\n\n[${notices.join(". ")}]` : truncation.content;
	return {
		content: [{ type: "text" as const, text: output }],
		details: Object.keys(details).length > 0 ? details : undefined,
	};
}

type Execute = ToolDefinition["execute"];

/** The built-in tool's definition, run on the VM with `~` in `path` meaning the VM's home. */
function onVm(
	host: ToolHost,
	definition: ToolDefinition,
	run: (link: VmLink, ...args: Parameters<Execute>) => ReturnType<Execute>,
): ToolDefinition {
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			try {
				const link = await host.link();
				const input = params as { path?: string };
				const inVm = input.path?.startsWith("~") ? { ...input, path: vmPath(input.path, await link.home(signal), host.skills()) } : input;
				return await run(link, id, inVm, signal, onUpdate, ctx);
			} catch (error) {
				throw printableError(error);
			}
		},
	};
}

/** The tools that replace pi's, each with the built-in's name, schema and result shape. */
export function boatTools(host: ToolHost, cwd: string): ToolDefinition[] {
	const builtin = <T>(definition: T) => definition as unknown as ToolDefinition;
	const read = builtin(createReadToolDefinition(cwd));
	const write = builtin(createWriteToolDefinition(cwd));
	const edit = builtin(createEditToolDefinition(cwd));
	const ls = builtin(createLsToolDefinition(cwd));
	const find = builtin(createFindToolDefinition(cwd));
	const grepDefinition = builtin(createGrepToolDefinition(cwd));
	return [
		bashTool(host, cwd),
		onVm(host, read, (link, ...args) => {
			const operations = readOperations(link, host.skills(), args[2]);
			return builtin(createReadToolDefinition(cwd, { operations, autoResizeImages: host.autoResizeImages() })).execute(...args);
		}),
		onVm(host, write, (link, ...args) =>
			builtin(createWriteToolDefinition(cwd, { operations: writeOperations(link, args[2]) })).execute(...args),
		),
		{
			...onVm(host, edit, (link, ...args) =>
				builtin(createEditToolDefinition(cwd, { operations: editOperations(link, args[2]) })).execute(...args),
			),
			// The built-in preview reads the file on this machine.
			renderShell: "default",
			renderCall: (args, theme) =>
				new Text(`${theme.fg("toolTitle", theme.bold("edit"))} ${theme.fg("accent", printable(String((args as { path?: unknown }).path ?? "")))}`, 0, 0),
			renderResult: (result, _options, theme, context) => {
				const diff = (result.details as { diff?: string } | undefined)?.diff;
				const error = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
				return new Text(context.isError ? theme.fg("error", printable(error)) : diff ? renderDiff(printable(diff)) : "", 0, 0);
			},
		},
		{
			...onVm(host, ls, (link, ...args) =>
				builtin(createLsToolDefinition(cwd, { operations: lsOperations(link, args[2]) })).execute(...args),
			),
			defaultActive: false,
		},
		{
			...onVm(host, find, (link, ...args) =>
				builtin(createFindToolDefinition(cwd, { operations: findOperations(link, args[2]) })).execute(...args),
			),
			defaultActive: false,
		},
		{
			...onVm(host, grepDefinition, (link, _id, params, signal, _onUpdate, ctx) => {
				const input = params as GrepInput;
				return grep(link, input, path.resolve(ctx?.cwd ?? cwd, input.path || "."), signal);
			}),
			defaultActive: false,
		},
	];
}
