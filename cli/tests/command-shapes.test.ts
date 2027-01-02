import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
	const root = mkdtempSync(join(tmpdir(), "shapes-"));
	mkdirSync(join(root, "sub"));
	writeFileSync(
		join(root, "sub", "math.test.ts"),
		'import { test, expect } from "bun:test";\ntest("a", () => expect(1).toBe(1));\n',
	);
	const init = runKernel(root, ["init"]);
	if (init.status !== 0) throw new Error(`init failed: ${init.stderr}`);
	const created = runKernel(root, [
		"n",
		"shapes",
		"-t",
		"t",
		"--no-spec-required",
		"--reason",
		"test",
	]);
	const session = (created.stdout + created.stderr).match(
		/\b(\d{6}_\d{4}_\w+)/,
	)?.[1] as string;
	runKernel(root, ["st", "T-01", "--session", session]);
	return { root, session };
}

const OPERATOR_SHAPES: Array<[string, string]> = [
	["cd sub && bun test", "&&"],
	["bun test | tail -5", "|"],
	["bun test > out.log 2>&1", ">"],
	["bun test; echo done", ";"],
	["cd sub; bun test", ";"],
	["CI=1 bun test", "NAME=value"],
];

describe("shell-shaped -x commands refuse before starting with a working form", () => {
	for (const [command, label] of OPERATOR_SHAPES) {
		test(`refuses ${label}: ${command}`, () => {
			const { root, session } = fixtureProject();
			const proc = runKernel(root, [
				"d",
				"T-01",
				"--session",
				session,
				"-x",
				command,
			]);
			expect(proc.status).toBe(2);
			const out = proc.stdout + proc.stderr;
			expect(out).toContain("one program without a shell");
			expect(out).toContain("bash -c");
			// the suggested form embeds the original command
			expect(out).toContain(command.replace(/cd sub/, "cd sub"));
		});
	}

	test("the suggested bash -c form really runs the tests when pasted as is", () => {
		const { root, session } = fixtureProject();
		// what the message suggests for: cd sub && bun test
		const proc = runKernel(root, [
			"d",
			"T-01",
			"--session",
			session,
			"-x",
			'bash -c "cd sub && bun test"',
		]);
		expect(proc.status).toBe(0);
	});

	test("env NAME=value form keeps working", () => {
		const { root, session } = fixtureProject();
		const proc = runKernel(root, [
			"d",
			"T-01",
			"--session",
			session,
			"-x",
			'env CI=1 bash -c "cd sub && bun test"',
		]);
		expect(proc.status).toBe(0);
	});
});

describe("quoted operators are never refused", () => {
	const QUOTED: string[] = [
		'grep "a && b" file',
		'bun test -t "x | y"',
		'grep "a;b" file',
		'echo "a > b"',
		"grep 'a && b' file",
		'node -e "console.log(1<2)"',
		'bun test -t "x || y"',
		'printf "100%"',
		'grep -e "2>&1" log.txt',
		'bash -c "cd sub && bun test"',
	];
	for (const command of QUOTED) {
		test(`not refused: ${command}`, () => {
			const { root, session } = fixtureProject();
			const proc = runKernel(root, [
				"d",
				"T-01",
				"--session",
				session,
				"-x",
				command,
			]);
			const out = proc.stdout + proc.stderr;
			// may fail because the program does not exist, but never with the
			// argv-only refusal
			expect(out).not.toContain("one program without a shell");
			expect(out).not.toContain("argv-only");
		});
	}
});

describe("weak-check warnings see through the bash -c form", () => {
	test('bash -c "cat file" still classifies existence-only', () => {
		expect(classifyEvidenceStrength(['bash -c "cat receipt.jsonl"'])).toBe(
			"existence_only",
		);
	});
	test('bash -c "wc -l file" still classifies existence-only', () => {
		expect(classifyEvidenceStrength(['bash -c "wc -l receipt.jsonl"'])).toBe(
			"existence_only",
		);
	});
});
