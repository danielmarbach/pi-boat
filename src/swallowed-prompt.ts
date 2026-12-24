import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const FLAGS = new Set(["--boat", "--boat-yes"]);
const START_TIMEOUT_MS = 30_000;

/** The words pi's argument parser took as the value of a pi-boat flag and then dropped, as they are boolean. */
export function swallowedPrompts(argv: readonly string[]): { flag: string; prompt: string }[] {
	const end = argv.indexOf("--");
	return (end < 0 ? argv : argv.slice(0, end)).flatMap((flag, index) => {
		const prompt = argv[index + 1];
		if (!FLAGS.has(flag) || prompt === undefined || prompt.startsWith("-") || prompt.startsWith("@")) return [];
		return [{ flag, prompt }];
	});
}

/** Submit them as the prompts they were meant to be. RPC mode takes no prompt from the command line. */
export async function submitSwallowedPrompts(pi: ExtensionAPI, ctx: ExtensionContext, argv: readonly string[]): Promise<void> {
	if (ctx.mode === "rpc") return;
	for (const [index, { flag, prompt }] of swallowedPrompts(argv).entries()) {
		const short = prompt.length > 60 ? `${prompt.slice(0, 60)}...` : prompt;
		const notice = `pi-boat: pi read ${JSON.stringify(short)} as the value of ${flag}; it is sent as your prompt. Put ${flag} last.`;
		if (ctx.hasUI) ctx.ui.notify(notice, "warning");
		else process.stderr.write(`${notice}\n`);
		if (ctx.mode === "tui") pi.sendUserMessage(prompt, index === 0 ? undefined : { deliverAs: "followUp" });
		else await submitAndWait(pi, prompt);
	}
}

/** `pi -p` ends once it has no prompt left, so `session_start` has to stay until this one is answered. */
async function submitAndWait(pi: ExtensionAPI, prompt: string): Promise<void> {
	const started = Promise.withResolvers<boolean>();
	const settled = Promise.withResolvers<void>();
	const unsubscribe = [
		pi.on("agent_start", () => started.resolve(true)),
		pi.on("agent_settled", () => settled.resolve()),
	];
	const timeout = new AbortController();
	try {
		pi.sendUserMessage(prompt);
		// A prompt that pi refuses, for lack of a model key for instance, never starts.
		const late = delay(START_TIMEOUT_MS, false, { signal: timeout.signal });
		if (await Promise.race([started.promise, late])) await settled.promise;
	} finally {
		timeout.abort();
		for (const off of unsubscribe) off();
	}
}
