import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
	const root = mkdtempSync(join(tmpdir(), `dd-${name}-`));
	writeProjectContract(root);
	spawnSync("git", ["init", "-q", "."], { cwd: root });
	spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], {
		cwd: root,
	});
	return root;
}

function out(result: ReturnType<typeof spawnSync>): string {
	return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function newSession(root: string, theme: string, extra: string[] = []) {
	return runKernel(root, [
		"n",
		theme,
		"-t",
		"T-01 task",
		"--start",
		"--no-spec-required",
		"--reason",
		"test",
		...extra,
	]);
}

function sessionId(output: string): string {
	return output.match(/session created: (\S+)/)?.[1] ?? "";
}

describe("discard and duplicate sessions", () => {
	// real case: Logs_Obsidian 14:25 — two same-theme sessions, the second
	// empty, closing it took four more calls and a fake proof
	test("duplicate theme within 2 minutes prints the open empty session", () => {
		const root = setup("dup");
		const first = newSession(root, "blood-r61-large-vault");
		const firstId = sessionId(out(first));
		const second = newSession(root, "blood-r61-large-vault");
		expect(second.status).toBe(0);
		const text = out(second);
		expect(text).toContain("session already open:");
		expect(text).toContain(firstId);
		expect(text).not.toContain("session created:");
	});

	test("--force creates the second session anyway", () => {
		const root = setup("force");
		newSession(root, "same-theme");
		const forced = newSession(root, "same-theme", ["--force"]);
		expect(out(forced)).toContain("session created:");
	});

	test("an empty session is discarded in one call without inventing proof", () => {
		const root = setup("discard");
		const created = newSession(root, "mistaken");
		const sid = sessionId(out(created));
		const result = runKernel(root, [
			"c",
			"-S",
			sid,
			"--discard",
			"--reason",
			"mistaken duplicate",
		]);
		expect(result.status).toBe(0);
		expect(out(result)).toContain(`session discarded: ${sid}`);
		const events = readFileSync(
			join(root, ".afol", "data", "events", "events.jsonl"),
			"utf8",
		);
		// written as workbench.close with detail.discarded so the old afol
		// (fixed type list) still accepts the ledger after a rollback
		expect(events).toContain('"type":"workbench.close"');
		expect(events).toContain('"discarded":true');
	});

	test("discard refuses when the session has work and says what was found", () => {
		const root = setup("refuse");
		const created = newSession(root, "worked");
		const sid = sessionId(out(created));
		writeFileSync(join(root, "notes.md"), "real work\n", "utf8");
		const done = runKernel(root, [
			"d",
			"-S",
			sid,
			"T-01",
			"-x",
			"test -f notes.md",
		]);
		expect(done.status).toBe(0);
		const result = runKernel(root, [
			"c",
			"-S",
			sid,
			"--discard",
			"--reason",
			"try",
		]);
		expect(result.status).not.toBe(0);
		const text = out(result);
		expect(text).toContain("cannot discard");
		expect(text).toContain("task T-01 is done");
		expect(text).toContain("passing evidence");
		expect(text).toContain("notes.md");
	});

	test("discard requires a reason", () => {
		const root = setup("noreason");
		const created = newSession(root, "noreason");
		const sid = sessionId(out(created));
		const result = runKernel(root, ["c", "-S", sid, "--discard"]);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("Missing --reason");
	});

	// real case: GRE-test-prep 14:08/14:39 — a failing check then a passing
	// one for the same task; close must say so in one neutral line
	test("close prints one neutral line for checks failed before the accepted one", () => {
		const root = setup("note");
		const created = newSession(root, "retry");
		const sid = sessionId(out(created));
		writeFileSync(join(root, "notes.md"), "x\n", "utf8");
		runKernel(root, ["d", "-S", sid, "T-01", "-x", "bun -e 'process.exit(1)'"]);
		runKernel(root, ["d", "-S", sid, "T-01", "-x", "test -f notes.md"]);
		const closed = runKernel(root, [
			"c",
			"-S",
			sid,
			"--allow-no-report",
			"--reason",
			"test",
		]);
		expect(closed.status).toBe(0);
		const text = out(closed);
		expect(text).toContain("1 check(s) failed before the accepted one");
		expect(text).toContain("process.exit(1)");
	});

	test("close prints nothing when the first check passes", () => {
		const root = setup("quiet");
		const created = newSession(root, "clean");
		const sid = sessionId(out(created));
		writeFileSync(join(root, "notes.md"), "x\n", "utf8");
		runKernel(root, ["d", "-S", sid, "T-01", "-x", "test -f notes.md"]);
		const closed = runKernel(root, [
			"c",
			"-S",
			sid,
			"--allow-no-report",
			"--reason",
			"test",
		]);
		expect(out(closed)).not.toContain("failed before the accepted one");
	});
});

describe("close refusal points to discard", () => {
	test("refused close on an empty in-progress session prints the discard form", () => {
		const root = setup("close-hint");
		const created = newSession(root, "mistaken");
		expect(created.status).toBe(0);
		const id = sessionId(out(created));
		// the real case: agent tries plain close, T-01 is in progress, close refuses
		const refused = runKernel(root, [
			"c",
			"--allow-no-report",
			"--reason",
			"trying to close",
		]);
		const text = out(refused);
		expect(refused.status).not.toBe(0);
		expect(text).toContain(`afol c -S ${id} --discard --reason`);
	});
	test("refused close with real work does not print the discard form", () => {
		const root = setup("close-no-hint");
		const created = newSession(root, "real-work");
		expect(created.status).toBe(0);
		const id = sessionId(out(created));
		writeFileSync(join(root, "work.txt"), "real output", "utf8");
		const refused = runKernel(root, [
			"c",
			"--allow-no-report",
			"--reason",
			"trying to close",
		]);
		const text = out(refused);
		expect(refused.status).not.toBe(0);
		expect(text).not.toContain("--discard");
	});
});
