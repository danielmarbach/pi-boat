// How commands that are still in the VM are put into words.
import type { LeftoverJob } from "./jobs.ts";

export const LISTED_LEFTOVERS = 20;

export function leftoverLines(jobs: readonly LeftoverJob[]): string[] {
	const more = jobs.length - LISTED_LEFTOVERS;
	return [
		...jobs.slice(0, LISTED_LEFTOVERS).flatMap((job) => [`  ${job.how}: ${job.command || job.id}`, `    log: ${job.logPath}`]),
		...(more > 0 ? [`  and ${more} more`] : []),
	];
}
