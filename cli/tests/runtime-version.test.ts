import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	MINIMUM_BUN_VERSION,
	unsupportedBunRuntime,
} from "../core/runtime-version";

const repoRoot = join(import.meta.dir, "..", "..");

describe("unsupportedBunRuntime", () => {
	test("rejects versions below the minimum with both versions in the message", () => {
		for (const version of ["1.3.14", "1.4.4"]) {
			const message = unsupportedBunRuntime(version);
			expect(message).not.toBeNull();
			expect(message).toContain(version);
			expect(message).toContain(MINIMUM_BUN_VERSION);
			expect(message).toStartWith("err unsupported-bun-runtime ");
		}
	});

	test("accepts the minimum and newer versions", () => {
		for (const version of ["1.4.5", "1.4.10", "1.5.0"]) {
			expect(unsupportedBunRuntime(version)).toBeNull();
		}
	});

	test("matches package.json engines and packageManager pins", () => {
		const packageJson = JSON.parse(
			readFileSync(join(repoRoot, "package.json"), "utf8"),
		) as { engines?: { bun?: string }; packageManager?: string };
		expect(packageJson.engines?.bun).toBe(`>=${MINIMUM_BUN_VERSION}`);
		expect(packageJson.packageManager).toBe(`bun@${MINIMUM_BUN_VERSION}`);
	});

	test("root launcher message advertises the same minimum", () => {
		const launcher = readFileSync(join(repoRoot, "afol"), "utf8");
		expect(launcher).toContain(`>=${MINIMUM_BUN_VERSION}`);
	});

	test("every CI job pins the minimum Bun version", () => {
		const source = readFileSync(
			join(repoRoot, ".github", "workflows", "ci.yml"),
			"utf8",
		);
		const workflow = Bun.YAML.parse(source) as {
			jobs?: Record<string, { steps?: { with?: Record<string, unknown> }[] }>;
		};
		const jobs = Object.values(workflow.jobs ?? {});
		expect(jobs.length).toBeGreaterThan(0);
		for (const job of jobs) {
			const pins = (job.steps ?? [])
				.map((step) => step.with?.["bun-version"])
				.filter((value) => value !== undefined);
			expect(pins).toEqual([MINIMUM_BUN_VERSION]);
		}
	});
});
