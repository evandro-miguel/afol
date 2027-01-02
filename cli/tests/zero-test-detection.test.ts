import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { detectZeroTestRun } from "../services/workbench/verify";

type Fixture = {
	sha256: string;
	category: string;
	runner: string;
	accepted: boolean;
	output: string;
};

const fixtures = JSON.parse(
	readFileSync(
		join(__dirname, "fixtures", "zero-test-runner-outputs.json"),
		"utf8",
	),
) as Record<string, Fixture>;

describe("zero-test detection on frozen real runner output", () => {
	test("every fixture output matches its frozen sha256", () => {
		for (const [id, fixture] of Object.entries(fixtures)) {
			const digest = createHash("sha256")
				.update(fixture.output, "utf8")
				.digest("hex");
			expect({ id, digest }).toEqual({ id, digest: fixture.sha256 });
		}
	});

	for (const [id, fixture] of Object.entries(fixtures)) {
		if (fixture.category === "zero" && !fixture.accepted) {
			test(`zero case warns: ${id}`, () => {
				expect(detectZeroTestRun(fixture.output)).toBe(true);
			});
		}
		if (fixture.category === "zero" && fixture.accepted) {
			test(`accepted miss stays quiet: ${id}`, () => {
				expect(detectZeroTestRun(fixture.output)).toBe(false);
			});
		}
		if (fixture.category === "passing") {
			test(`passing case never warns: ${id}`, () => {
				expect(detectZeroTestRun(fixture.output)).toBe(false);
			});
		}
	}
});
