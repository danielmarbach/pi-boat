// `/boat init` in a boat session: a new session in which the agent writes and proves the setup script in the VM.
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { refuse, say } from "./commands.ts";
import { proveTask } from "./prompts.ts";
import type { BoatSession } from "./session.ts";

export async function init(session: BoatSession, ctx: ExtensionCommandContext, notes: string): Promise<void> {
	if (!ctx.hasUI) {
		refuse(ctx, "pi-boat: /boat init opens a new session, so it needs pi's UI");
		return;
	}
	if (!ctx.isIdle()) {
		say(ctx, "pi-boat: the agent is working; run /boat init when it is done", "warning");
		return;
	}
	await session.usable();
	const task = proveTask(notes);
	const parentSession = ctx.sessionManager.getSessionFile();
	await ctx.newSession({
		...(parentSession === undefined ? {} : { parentSession }),
		withSession: async (fresh) => {
			say(fresh, "Making the repository ready for boat in a new session. /resume brings you back to the one before.");
			// Not awaited: it resolves when the agent is done, and until then the user can steer.
			fresh.sendUserMessage(task).catch((error: Error) => say(fresh, `pi-boat: ${error.message}`, "error"));
		},
	});
}
