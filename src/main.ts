import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	SessionStartEvent,
	ToolCallEvent,
	ToolCallEventResult,
	UserBashEvent,
	UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import { collectAtClose, deliver, say, statusReport } from "./commands.ts";
import { printable } from "./commits.ts";
import { guardToolCall } from "./guard.ts";
import { init } from "./init.ts";
import { onboard } from "./onboard.ts";
import { remove } from "./remove.ts";
import { BoatSession } from "./session.ts";
import { requireChildExtension } from "./subagents.ts";
import { submitSwallowedPrompts } from "./swallowed-prompt.ts";
import { boatTools, type ToolHost, userBashOperations } from "./tools.ts";
import type { LoadedSkill } from "./vm-operations.ts";

/** What the entry file and the child extension delegate to, in a boat session only. */
export interface Guards {
	start(ctx: ExtensionContext, reason?: SessionStartEvent["reason"]): Promise<void>;
	toolCall(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined>;
	userBash(event: UserBashEvent): UserBashEventResult;
}

const REMOTE_TOOLS_EVENT = "pi:tools-remote";
const REMOTE_TOOLS_SOURCE = "pi-boat";

/** Constant, so that the model's prompt cache survives. */
const PROMPT = [
	"Your tools run in a disposable Linux VM, not on the user's machine.",
	"The repository is in the VM at the same path, with what was committed when the session started.",
	"Commit your work on the current branch: the user gets it back as commits.",
	"Apart from the skill documents listed here, files of the user's machine are not available.",
].join("\n");

const failed = (output: string): UserBashEventResult => ({
	result: { output, exitCode: 1, cancelled: false, truncated: false },
});

/** `child`: a pi-subagents child, which only connects to the VM its parent prepared. */
export default function boat(pi: ExtensionAPI, { child = false } = {}): Guards {
	let session: BoatSession | undefined;
	let skills: LoadedSkill[] = [];
	let registration: { dispose(): void } | undefined;
	let announced = false;
	let status: (text: string | undefined) => void = () => {};

	const announce = (active: boolean) => {
		if (!active && !announced) return;
		announced = active;
		pi.events.emit(REMOTE_TOOLS_EVENT, { active, source: REMOTE_TOOLS_SOURCE });
	};

	const host: ToolHost = {
		link: async () => {
			if (!session) throw new Error("pi-boat is not running");
			return (await session.usable()).link;
		},
		stopped: async () => session?.stopped(),
		skills: () => skills,
		autoResizeImages: () => pi.getSettings().images?.autoResize ?? true,
		status: (text) => status(text),
	};

	const registerTools = (ctx: ExtensionContext) => {
		// Only tools this session has, and only as active as they were: `--tools` and `--no-builtin-tools` keep their meaning.
		const listed = new Set(pi.getAllTools().map((tool) => tool.name));
		const active = pi.getActiveTools();
		for (const tool of boatTools(host, ctx.cwd)) if (listed.has(tool.name)) pi.registerTool(tool);
		pi.setActiveTools(active);
	};

	// A child's tools are registered while it loads: pi-subagents adds a `bash` that runs on this machine unless it sees one.
	if (child) for (const tool of boatTools(host, process.cwd())) pi.registerTool(tool);

	const verbs: Record<string, (session: BoatSession, ctx: ExtensionCommandContext, rest: string) => Promise<void>> = {
		status: async (current, ctx) => say(ctx, await statusReport(current)),
		retry: async (current, ctx) => {
			await current.retry();
			say(ctx, await statusReport(current));
		},
		deliver,
		init,
		rm: remove,
	};

	const registerCommand = () => {
		pi.registerCommand("boat", {
			description: `Work in a boat VM: ${Object.keys(verbs).join(", ")}`,
			getArgumentCompletions: (prefix) =>
				Object.keys(verbs)
					.filter((verb) => verb.startsWith(prefix))
					.map((verb) => ({ value: verb, label: verb })),
			handler: async (args, ctx) => {
				const [verb = "", rest = ""] = args.trim().split(/\s+([\s\S]*)/, 2);
				const run = Object.hasOwn(verbs, verb || "status") ? verbs[verb || "status"] : undefined;
				if (!session && run === init) {
					await onboard(pi, ctx, rest).catch((error: Error) => say(ctx, `pi-boat: ${error.message}`, "error"));
					return;
				}
				if (!session) {
					say(ctx, "This session runs on your machine. Start pi --boat to work in a VM, or prepare this repository for it with /boat init.");
					return;
				}
				if (!run || (rest !== "" && run !== init)) {
					say(ctx, `Usage: /boat ${Object.keys(verbs).join(" | ")}`, "warning");
					return;
				}
				await run(session, ctx, rest).catch((error: Error) => say(ctx, `pi-boat: ${error.message}`, "error"));
			},
		});
	};

	if (!child) registerCommand();

	const close = async () => {
		const closing = session;
		session = undefined;
		await closing?.close();
		registration?.dispose();
		registration = undefined;
	};

	pi.on("before_agent_start", (event) => {
		if (!session) return;
		skills = event.systemPromptOptions.skills ?? [];
		event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, boat: PROMPT };
	});

	pi.on("context", (event) => session?.requested(event.messages));

	pi.on("session_shutdown", async () => {
		announce(false);
		await close();
	});

	return {
		async start(ctx, reason) {
			// pi can start the same session twice.
			if (session?.sessionId === ctx.sessionManager.getSessionId()) return;
			announce(true);
			await close();
			const inheritedChild = !child && process.env.PI_SUBAGENT_CHILD === "1";
			const connectOnly = child || inheritedChild;
			const current = new BoatSession(pi, ctx, { connectOnly, inheritedChild });
			session = current;
			if (!connectOnly) current.beforeClose.push((live, signal) => collectAtClose(current, ctx, live, signal));
			status = (text) => ctx.ui.setStatus("boat", text === undefined ? undefined : printable(text));
			if (!child) {
				registerTools(ctx);
			}
			let unguarded: Error | undefined;
			if (!connectOnly) {
				try {
					registration = await requireChildExtension(pi, current.sessionId);
				} catch (error) {
					unguarded = error as Error;
				}
			}
			current.start(() => {
				if (unguarded) throw unguarded;
			});
			// Throwing here makes pi-subagents refuse the launch.
			if (child) await current.ready();
			else if (reason === "startup" && !connectOnly) await submitSwallowedPrompts(pi, ctx, process.argv.slice(2));
		},

		async toolCall(event, ctx) {
			if (!session) return { block: true, reason: "pi-boat is not running, nothing runs on your machine instead" };
			await session.settled();
			if (child && session.failure !== undefined) return { block: true, reason: `pi-boat is not ready: ${session.failure}` };
			return guardToolCall(pi, session, event, ctx.cwd);
		},

		userBash(event) {
			if (!session) return failed("pi-boat is not running, nothing runs on your machine instead");
			if (session.failure !== undefined) return failed(session.notReady(session.failure));
			return { operations: userBashOperations(host, event.command) };
		},
	};
}
