import type {
	ExtensionAPI,
	ExtensionContext,
	SessionStartEvent,
	ToolCallEvent,
	ToolCallEventResult,
	UserBashEvent,
	UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import { guardToolCall } from "./guard.ts";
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
	let status: (text: string | undefined) => void = () => {};
	let registered = false;

	const host: ToolHost = {
		link: async () => {
			if (!session) throw new Error("pi-boat is not running");
			return (await session.ready()).link;
		},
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

	const registerCommand = () => {
		pi.registerCommand("boat", {
			description: "The boat VM of this session: status, retry",
			getArgumentCompletions: (prefix) =>
				["status", "retry"].filter((verb) => verb.startsWith(prefix)).map((verb) => ({ value: verb, label: verb })),
			handler: async (args, ctx) => {
				const verb = args.trim() || "status";
				if (!session || (verb !== "status" && verb !== "retry")) {
					ctx.ui.notify("Usage: /boat status | retry", "warning");
					return;
				}
				if (verb === "retry") await session.retry();
				ctx.ui.notify(await session.status(), "info");
			},
		});
	};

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

	pi.on("session_shutdown", close);

	return {
		async start(ctx, reason) {
			// pi can start the same session twice.
			if (session?.sessionId === ctx.sessionManager.getSessionId()) return;
			await close();
			const connectOnly = child || process.env.PI_SUBAGENT_CHILD === "1";
			const current = new BoatSession(pi, ctx, { connectOnly });
			session = current;
			status = (text) => ctx.ui.setStatus("boat", text);
			if (!child) {
				registerTools(ctx);
				if (!registered) registerCommand();
				registered = true;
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
			if (session.failure !== undefined) return failed(`pi-boat is not ready: ${session.failure} (/boat retry tries again)`);
			return { operations: userBashOperations(host, event.command) };
		},
	};
}
