// The tasks pi-boat gives to an agent.
import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), "utf8").trim();
const SETUP = read("setup");

const fill = (text: string, values: Record<string, string>) =>
	text.replace(/\{\{(\w+)\}\}/g, (_all, name: string) => values[name] ?? "");

const withNotes = (task: string, notes: string) =>
	notes === "" ? task : `${task}\n\n## What I know about this repository\n\n${notes}`;

/** On the user's machine, read-only: propose a setup. */
export const investigateTask = (notes: string) => withNotes(fill(read("investigate"), { setup: SETUP }), notes);

/** In a VM: write a setup, or check the one there is. */
export const proveTask = (notes: string) => withNotes(fill(read("prove"), { setup: SETUP }), notes);

/** In a VM whose setup failed. */
export const repairTask = (script: string, output: string) =>
	fill(read("repair"), { setup: SETUP, script, output: output.replaceAll("```", "'''") });
