import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { swallowedPrompts } from "../../src/swallowed-prompt.ts";

const prompts = (...argv: string[]) => swallowedPrompts(argv).map(({ prompt }) => prompt);

describe("a prompt after a pi-boat flag", () => {
	test("is found, since pi drops it as the flag's value", () => {
		assert.deepEqual(prompts("--boat", "fix the build"), ["fix the build"]);
		assert.deepEqual(prompts("-p", "--boat", "a", "--boat-yes", "b", "c"), ["a", "b"]);
	});

	test("is left alone when pi does not take it", () => {
		assert.deepEqual(prompts("--boat"), []);
		assert.deepEqual(prompts("fix", "--boat"), []);
		assert.deepEqual(prompts("--boat", "--boat-yes"), []);
		assert.deepEqual(prompts("--boat", "@file.md"), []);
		assert.deepEqual(prompts("--boat=true", "fix"), []);
		assert.deepEqual(prompts("--", "--boat", "fix"), []);
		assert.deepEqual(prompts("--session", "file.jsonl"), []);
	});
});
