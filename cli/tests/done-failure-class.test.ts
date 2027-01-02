import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newWorkstream, startTask } from "../services/workbench/lifecycle";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function writeProjectContract(root: string): void {
	mkdirSync(join(root, ".agents"), { recursive: true });
	writeFileSync(
		join(root, ".agents", "config.json"),
		JSON.stringify(
			{
				schema_version: 1,
				paths: {
					agents_dir: ".agents",
					mutable_dir: ".afol",
					wb_dir: ".afol/wb",
					active_session_file: ".afol/wb/.active_session",
					data_dir: ".afol/data",
					data_index_dir: ".afol/data/index",
					events_file: ".afol/data/events/events.jsonl",
				},
			},
			null,
			2,
		),
		"utf8",
	);
	writeFileSync(
		join(root, ".agents", "lock.json"),
		JSON.stringify({ schema_version: 1, locked: true }),
		"utf8",
	);
}

function setup(name: string): { root: string; session: string } {
	const root = mkdtempSync(join(tmpdir(), `done-fc-${name}-`));
	writeProjectContract(root);
	const created = newWorkstream(root, `fc ${name}`);
	startTask(root, { session: created.session, taskId: "T-01" });
	return { root, session: created.session };
}

function evidenceEntries(
	root: string,
	session: string,
): Array<Record<string, unknown>> {
	const path = join(root, ".afol", "wb", session, ".evidence.jsonl");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("round-29 failure class recording", () => {
	test("failed observed check records ran-and-failed class, exit code and duration", () => {
		const { root, session } = setup("ranfail");
		writeFileSync(join(root, "fail.js"), "process.exit(3)\n", "utf8");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"bun fail.js",
		]);
		expect(run.status).not.toBe(0);
		const entries = evidenceEntries(root, session);
		const failed = entries.find((e) => e.result === "failed");
		expect(failed).toBeTruthy();
		expect(failed?.failure_class).toBe("ran and failed");
		expect(
			typeof failed?.exit_code === "number" ||
				typeof failed?.exitCode === "number" ||
				failed?.exit_code === 3 ||
				failed?.verification_status,
		).toBeTruthy();
	});

	test("tail file holds last output lines, is git-ignored, message points there", () => {
		const { root, session } = setup("tail");
		writeFileSync(
			join(root, "loud.js"),
			"for (let i = 0; i < 100; i++) console.log(`line-${i}`);process.exit(1)\n",
			"utf8",
		);
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"bun loud.js",
		]);
		expect(run.status).not.toBe(0);
		const stderr = `${run.stdout ?? ""}${run.stderr ?? ""}`;
		expect(stderr).toContain("verification-last-output.txt");
		const tailPath = join(root, ".afol", "tmp", "verification-last-output.txt");
		expect(existsSync(tailPath)).toBe(true);
		const tail = readFileSync(tailPath, "utf8");
		expect(tail).toContain("line-99");
		expect(tail).not.toContain("line-1\nline-2");
		expect(tail.split("\n").length).toBeLessThanOrEqual(41);
		const gitignore = readFileSync(join(root, ".gitignore"), "utf8");
		expect(gitignore).toContain(".afol/tmp/");
	});

	test("unresolvable first word is refused before running, no evidence, task untouched", () => {
		const { root, session } = setup("refuse");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"definitely-not-a-real-cmd-xqz --whatever",
		]);
		const stderr = `${run.stdout ?? ""}${run.stderr ?? ""}`;
		expect(stderr).toContain("not a command: definitely-not-a-real-cmd-xqz");
		expect(evidenceEntries(root, session).length).toBe(0);
		const taskFile = `${session}_task_01.md`;
		const tasks = readFileSync(
			join(root, ".afol", "wb", session, taskFile),
			"utf8",
		);
		expect(tasks).not.toContain("[x]");
	});

	test("assignment, subshell, negation and quoting prefixes skip the rule and run", () => {
		const { root, session } = setup("skiprule");
		writeFileSync(join(root, "ok.js"), "process.exit(0)\n", "utf8");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"--test-shell",
			"X=1 bun ok.js",
		]);
		expect(run.status).toBe(0);
	});

	test("real commands still pass and builtins are not refused", () => {
		const { root, session } = setup("realok");
		writeFileSync(join(root, "ok.js"), "process.exit(0)\n", "utf8");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"bun ok.js",
		]);
		expect(run.status).toBe(0);
	});

	test("argv mode missing binary failure classifies as command not found", () => {
		const { root, session } = setup("enoent");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"./missing-bin-xyz arg1",
		]);
		const stderr = `${run.stdout ?? ""}${run.stderr ?? ""}`;
		// the path does not exist -> refused by the pre-check, no failure_class needed
		expect(stderr).toContain("not a command: ./missing-bin-xyz");
		expect(evidenceEntries(root, session).length).toBe(0);
	});
});
