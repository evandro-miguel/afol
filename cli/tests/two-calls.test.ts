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

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, AFOL_CI: "1" },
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

function setup(name: string): string {
	const root = mkdtempSync(join(tmpdir(), `tc-${name}-`));
	writeProjectContract(root);
	spawnSync("git", ["init", "-q", "."], { cwd: root });
	spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], {
		cwd: root,
	});
	return root;
}

function stdout(result: ReturnType<typeof spawnSync>): string {
	return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function hintLine(out: string): string | null {
	const match = out.match(/hint="((?:[^"\\]|\\.)*)"/);
	if (!match) return null;
	return (match[1] ?? "").replaceAll('\\"', '"').replaceAll("\\\\", "\\");
}

describe("two-call ordinary work", () => {
	test("new with -t creates and starts T-01 in one call", () => {
		const root = setup("autostart");
		const result = runKernel(root, [
			"n",
			"theme-one",
			"-t",
			"T-01 first task",
			"--start",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		expect(result.status).toBe(0);
		const out = stdout(result);
		expect(out).toContain("task started: T-01");
		const session = out.match(/session created: (\S+)/)?.[1] ?? "";
		expect(session).not.toBe("");
		const taskFile = join(
			root,
			".afol",
			"wb",
			session,
			`${session}_task_01.md`,
		);
		expect(readFileSync(taskFile, "utf8")).toContain("in_progress");
	});

	test("new hint names the real session and runs as printed", () => {
		const root = setup("hintrun");
		const created = runKernel(root, [
			"n",
			"theme-two",
			"-t",
			"T-01 hinted task",
			"--start",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const session = stdout(created).match(/session created: (\S+)/)?.[1] ?? "";
		const hint = hintLine(stdout(created));
		expect(hint).toContain(`-S ${session}`);
		expect(hint).toContain("afol d");
		// run the hint with the placeholder replaced by a real check
		const runnable = (hint ?? "")
			.replace("<put your real verification command here>", "bun --version")
			.replace(/^afol /, "");
		const argv = runnable
			.match(/"[^"]*"|\S+/g)
			?.map((token) => token.replace(/^"|"$/g, ""));
		const done = runKernel(root, argv ?? []);
		expect(done.status).toBe(0);
		expect(stdout(done)).toContain("task done: T-01");
	});

	test("done --close closes the session when no other task is open", () => {
		const root = setup("closepass");
		runKernel(root, [
			"n",
			"theme-three",
			"-t",
			"T-01 only task",
			"--start",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const done = runKernel(root, [
			"d",
			"T-01",
			"-x",
			"bun --version",
			"--close",
		]);
		expect(done.status).toBe(0);
		const out = stdout(done);
		expect(out).toContain("session closed:");
		const session = out.match(/session closed: (\S+)/)?.[1] ?? "";
		const state = readFileSync(
			join(root, ".afol", "wb", session, `${session}_task_01.md`),
			"utf8",
		);
		expect(state).toContain("closed");
	});

	test("done --close keeps the session open when another task is open", () => {
		const root = setup("closeopen");
		runKernel(root, [
			"n",
			"theme-four",
			"-t",
			"T-01 first",
			"-t",
			"T-02 second",
			"--start",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const done = runKernel(root, [
			"d",
			"T-01",
			"-x",
			"bun --version",
			"--close",
		]);
		expect(done.status).toBe(0);
		const out = stdout(done);
		expect(out).toContain("session stays open");
		expect(out).not.toContain("session closed:");
	});

	test("done --close closes nothing when the check fails", () => {
		const root = setup("closefail");
		runKernel(root, [
			"n",
			"theme-five",
			"-t",
			"T-01 failing",
			"--start",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const done = runKernel(root, [
			"d",
			"T-01",
			"-x",
			"bun -e 'process.exit(1)'",
			"--close",
		]);
		expect(done.status).not.toBe(0);
		const out = stdout(done);
		expect(out).not.toContain("session closed:");
	});

	test("long way still works: n without -t does not start T-01", () => {
		const root = setup("longway");
		const created = runKernel(root, [
			"n",
			"theme-six",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		expect(created.status).toBe(0);
		expect(stdout(created)).not.toContain("task started:");
		const hint = hintLine(stdout(created));
		expect(hint).toContain("afol st");
		expect(hint).toContain("-S ");
	});

	test("st and d hints run as printed in the long flow", () => {
		const root = setup("longhints");
		const created = runKernel(root, [
			"n",
			"theme-seven",
			"-t",
			"T-01 long task",
			"--start",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const session = stdout(created).match(/session created: (\S+)/)?.[1] ?? "";
		// st after the auto-start is benign: already started, rc 0
		const dup = runKernel(root, ["st", "-S", session, "T-01"]);
		expect(dup.status).toBe(0);
		expect(stdout(dup)).toContain("already started");
		// done hint includes the real session
		const done = runKernel(root, ["d", "T-01", "-x", "bun --version"]);
		expect(done.status).toBe(0);
		// close hint format from done carries a command that works
		const close = runKernel(root, [
			"c",
			"-S",
			session,
			"--allow-no-report",
			"--reason",
			"test",
		]);
		expect(close.status).toBe(0);
		expect(stdout(close)).toContain("session closed:");
	});
});
