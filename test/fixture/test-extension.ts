// Loaded into the pi under test: a scripted model, and commands the tests need.
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "../../node_modules/@earendil-works/pi-ai/dist/providers/faux.js";

/** The text of a prompt that makes the model call these tools, one after the other; greedy, for scripts in scripts. */
export const SCRIPT = /<script>(.*)<\/script>/s;

// pi-subagents runs a launch's gate and verification commands only for a child that reports like this.
const ACCEPTED = `done
\`\`\`acceptance-report
${JSON.stringify({
	criteriaSatisfied: ["criterion-1", "criterion-2"].map((id) => ({ id, status: "satisfied", evidence: "done" })),
	changedFiles: [],
	testsAddedOrUpdated: [],
	commandsRun: [{ command: "true", result: "passed", summary: "ran" }],
	validationOutput: ["ok"],
	residualRisks: [],
	noStagedFiles: true,
	diffSummary: "none",
	reviewFindings: [],
	manualNotes: "none",
})}
\`\`\``;

interface Message {
	role: string;
	content?: unknown;
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (part as { text?: string }).text ?? "").join("")
			: "";

export default function testExtension(pi: ExtensionAPI): void {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "scripted", input: ["text", "image"] }] });
	pi.registerProvider(faux.provider);
	let requests = 0;
	faux.setResponses(
		Array.from({ length: 500 }, () => (context: unknown) => {
			const dump = process.env.PI_BOAT_TEST_DUMP;
			if (dump) writeFileSync(path.join(dump, `${process.pid}-${String(++requests).padStart(4, "0")}.json`), JSON.stringify(context));
			const messages = (context as { messages: Message[] }).messages;
			const from = messages.findLastIndex((message) => message.role === "user" && SCRIPT.test(textOf(message.content)));
			const script = from < 0 ? [] : (JSON.parse(SCRIPT.exec(textOf(messages[from]?.content))?.[1] as string) as [string, object][]);
			const done = messages.slice(from + 1).filter((message) => message.role === "toolResult").length;
			const next = script[done];
			return next
				? fauxAssistantMessage(fauxToolCall(next[0], next[1] as Parameters<typeof fauxToolCall>[1]), { stopReason: "toolUse" })
				: fauxAssistantMessage(JSON.stringify(messages).includes("acceptance-report") ? ACCEPTED : "done");
		}),
	);

	pi.events.on("pi:tools-remote", (data) => {
		const file = process.env.PI_BOAT_TEST_EVENTS;
		if (file) appendFileSync(file, `${JSON.stringify(data)}\n`);
	});

	pi.registerCommand("test-reload", { handler: async (_args, ctx) => ctx.reload() });
	pi.registerCommand("test-tools", {
		handler: async (file) => {
			const all = pi.getAllTools().map((tool) => ({ name: tool.name, owner: tool.sourceInfo.path }));
			writeFileSync(file.trim(), JSON.stringify({ all, active: pi.getActiveTools() }));
		},
	});
}
