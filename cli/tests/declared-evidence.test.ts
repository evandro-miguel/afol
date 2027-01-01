import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyEvidenceStrength } from "../services/workbench/verify";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(
	cwd: string,
	args: string[],
): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
	});
	return {
		status: result.status,
		stdout: String(result.stdout),
		stderr: String(result.stderr),
	};
}

function fixtureProject(): { root: string; session: string } {
	const root = mkdtempSync(join(tmpdir(), "declared-evidence-"));
	writeFileSync(join(root, "index.ts"), "export const x = 1;\n");
	spawnSync("git", ["init", "-q", "."], { cwd: root });
	const init = runKernel(root, ["init"]);
	if (init.status !== 0) throw new Error(`init failed: ${init.stderr}`);
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], {
		cwd: root,
	});
	spawnSync(
		"git",
		["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
		{ cwd: root },
	);
	const created = runKernel(root, [
		"n",
		"declared",
		"-t",
		"one task",
		"--no-spec-required",
		"--reason",
		"test",
	]);
	const match = (created.stdout + created.stderr).match(/\b(\d{6}_\d{4}_\w+)/);
	if (!match) throw new Error(`no session in ${created.stdout}`);
	runKernel(root, ["st", "T-01", "--session", match[1] as string]);
	return { root, session: match[1] as string };
}

describe("declared evidence trap guidance", () => {
	test("recording declared passed evidence says it is kept as a note with the next command", () => {
		const { root, session } = fixtureProject();
		const proc = runKernel(root, [
			"evidence",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--command",
			"matrix 36/36 passed",
			"--result",
			"passed",
		]);
		expect(proc.status).toBe(0);
		const warning = (proc.stdout + proc.stderr)
			.split("\n")
			.find((line) => line.includes("declared"));
		expect(warning).toBeDefined();
		expect(warning).toContain("kept as a note");
		expect(warning).toContain("does not complete");
		expect(warning).toContain("afol d");
		expect(warning).toContain("-x");
	});

	test("done refusal counts the declared notes and says AFOL has to run the check itself", () => {
		const { root, session } = fixtureProject();
		for (let i = 0; i < 2; i++) {
			runKernel(root, [
				"evidence",
				"--session",
				session,
				"--task-id",
				"T-01",
				"--command",
				`declared claim ${i}`,
				"--result",
				"passed",
			]);
		}
		const proc = runKernel(root, [
			"done",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--command",
			"declared claim",
			"--result",
			"passed",
		]);
		expect(proc.status).toBe(2);
		const out = proc.stdout + proc.stderr;
		expect(out).toContain("3 declared notes");
		expect(out).toContain("AFOL has to run the check itself");
	});

	test("cat, wc, ls, test -f and test -s alone classify as existence-only", () => {
		for (const command of [
			"cat receipt.jsonl",
			"wc -l receipt.jsonl",
			"wc receipt.jsonl",
			"ls verification/",
			"test -f receipt.jsonl",
			"test -s receipt.jsonl",
		]) {
			expect({ command, c: classifyEvidenceStrength([command]) }).toEqual({
				command,
				c: "existence_only",
			});
		}
	});

	test("a command that runs a real check never warns", () => {
		for (const command of [
			"bun test",
			"pytest tests/",
			"grep -q PASS receipt.txt",
			"node scripts/check.mjs",
		]) {
			expect(classifyEvidenceStrength([command])).toBe("unclassified");
		}
	});

	test("the existence warning names -x and the time limit", () => {
		const { root, session } = fixtureProject();
		writeFileSync(join(root, "receipt.md"), "done\n");
		const proc = runKernel(root, [
			"d",
			"T-01",
			"--session",
			session,
			"-x",
			"cat receipt.md",
		]);
		expect(proc.status).toBe(0);
		const out = proc.stdout + proc.stderr;
		expect(out).toContain("only checks existence");
		expect(out).toContain("-x");
		expect(out).toContain("600000");
	});
});
