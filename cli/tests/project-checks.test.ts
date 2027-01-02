import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProjectChecks } from "../services/workbench/project-checks.ts";

function fixture(name: string, files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), `pc-${name}-`));
	for (const [rel, content] of Object.entries(files)) {
		const path = join(root, rel);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, content, "utf8");
	}
	return root;
}

describe("detectProjectChecks", () => {
	test("declared validation_commands always win and come first", () => {
		const root = fixture("declared", {
			".afol/adm/hooks/index.json": JSON.stringify({
				hooks: [
					{
						id: "X",
						enabled: true,
						events: ["all"],
						contributions: { validation_commands: ["just verify"] },
					},
				],
			}),
			"package.json": JSON.stringify({ scripts: { test: "bun test" } }),
		});
		const checks = detectProjectChecks(root);
		expect(checks[0]?.command).toBe("just verify");
		expect(checks[0]?.source).toContain("index.json");
	});

	test("node project with bun.lock suggests bun run test from package.json", () => {
		const root = fixture("bun", {
			"package.json": JSON.stringify({
				scripts: { test: "bun test", build: "tsc" },
			}),
			"bun.lock": "",
		});
		const checks = detectProjectChecks(root);
		expect(checks.map((c) => c.command)).toContain("bun run test");
		expect(checks.find((c) => c.command === "bun run test")?.source).toBe(
			"package.json",
		);
	});

	test("node project without bun lock suggests npm run test", () => {
		const root = fixture("npm", {
			"package.json": JSON.stringify({ scripts: { test: "vitest" } }),
			"package-lock.json": "{}",
		});
		expect(detectProjectChecks(root).map((c) => c.command)).toContain(
			"npm run test",
		);
	});

	test("python project with pytest suite suggests python3 -m pytest", () => {
		const root = fixture("pytest", {
			"tests/test_smoke.py": "def test_x(): pass",
			"pytest.ini": "[pytest]\n",
		});
		expect(detectProjectChecks(root).map((c) => c.command)).toContain(
			"python3 -m pytest",
		);
	});

	test("scripts-only project suggests validate/check scripts with their path", () => {
		const root = fixture("scripts", {
			"scripts/validate_inte.sh": "#!/bin/sh\n",
		});
		const checks = detectProjectChecks(root);
		expect(
			checks.some((c) => c.command.includes("scripts/validate_inte.sh")),
		).toBe(true);
		expect(checks[0]?.source).toContain("scripts/");
	});

	test("project with no check surface suggests nothing", () => {
		const root = fixture("empty", { "README.md": "hi" });
		expect(detectProjectChecks(root)).toEqual([]);
	});

	test("at most 3 commands", () => {
		const root = fixture("many", {
			"package.json": JSON.stringify({
				scripts: {
					test: "t",
					build: "b",
					lint: "l",
					typecheck: "tc",
					validate: "v",
				},
			}),
			"bun.lock": "",
			"pytest.ini": "[pytest]\n",
			"tests/test_x.py": "",
		});
		expect(detectProjectChecks(root).length).toBeLessThanOrEqual(3);
	});
});

describe("project check surfaces", () => {
	test("status output shows the CHECKS line when the project has checks", () => {
		const root = fixture("surface-status", {
			"package.json": JSON.stringify({ scripts: { test: "bun test" } }),
			"bun.lock": "",
		});
		const {
			formatProjectChecks,
		} = require("../services/workbench/project-checks.ts");
		const line = formatProjectChecks(root);
		expect(line).toContain("project checks:");
		expect(line).toContain("bun run test");
	});

	test("no CHECKS line where the project has no check surface", () => {
		const root = fixture("surface-empty", { "README.md": "hi" });
		const {
			formatProjectChecks,
		} = require("../services/workbench/project-checks.ts");
		expect(formatProjectChecks(root)).toBe("");
	});
});
