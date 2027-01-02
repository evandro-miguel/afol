import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { EVENT_LEDGER_LIMITS } from "../services/events/ledger";

const CLI = join(import.meta.dir, "..", "main.ts");
const ROTATION_ISSUE = "https://github.com/evandro-miguel/afol/issues/83";
const NEAR_LIMIT_CODE = "EVENT_LEDGER_NEAR_LIMIT";
const INSUFFICIENT_ROOM_CODE = "EVENT_LEDGER_INSUFFICIENT_ROOM";

type CliResult = {
	rc: number;
	stdout: string;
	stderr: string;
};

function runCli(root: string, args: string[]): CliResult {
	const result = spawnSync(process.execPath, [CLI, ...args], {
		cwd: root,
		encoding: "utf8",
	});
	return {
		rc: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function tempProject(label: string): string {
	const root = mkdtempSync(join(tmpdir(), `afol-ledger-limit-${label}-`));
	const init = runCli(root, ["init"]);
	if (init.rc !== 0)
		throw new Error(`init failed: ${init.stdout}${init.stderr}`);
	return root;
}

function ledgerPath(root: string): string {
	return join(root, ".afol", "data", "events", "events.jsonl");
}

function fillerRecord(id: string, padLength: number): Record<string, unknown> {
	return {
		id,
		ts: "2027-01-01T00:00:00.000Z",
		source: "cli-workbench",
		type: "workbench.append_log",
		session: "fill",
		detail: { pad: "x".repeat(padLength) },
	};
}

function fillLedgerToBytes(root: string, targetBytes: number): void {
	const path = ledgerPath(root);
	mkdirSync(join(path, ".."), { recursive: true });
	const size = existsSync(path) ? statSync(path).size : 0;
	const remaining = targetBytes - size;
	const emptyPad = fillerRecord("WSE-fill-final", 0);
	const baseLength = Buffer.byteLength(`${JSON.stringify(emptyPad)}
`);
	const padLength = remaining - baseLength;
	if (padLength < 0) throw new Error("cannot fit exact ledger final record");
	const finalLine = `${JSON.stringify(fillerRecord("WSE-fill-final", padLength))}
`;
	if (Buffer.byteLength(finalLine) !== remaining)
		throw new Error("final ledger filler length mismatch");
	appendFileSync(path, finalLine, "utf8");
	if (statSync(path).size !== targetBytes)
		throw new Error("ledger byte target mismatch");
}
function ledgerLineCount(path: string): number {
	if (!existsSync(path)) return 0;
	const text = readFileSync(path, "utf8");
	if (text.length === 0) return 0;
	return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function fillLedgerToLines(root: string, targetLines: number): void {
	const path = ledgerPath(root);
	const existing = ledgerLineCount(path);
	const lines: string[] = [];
	for (let index = existing + 1; index <= targetLines; index += 1) {
		// Blank physical lines are ignored by the semantic validator but still
		// count toward the hard append limit. Keep some in the fixture so the
		// warning uses physical lines rather than only parsed record rows.
		if (index % 100 === 0) {
			lines.push("\n");
			continue;
		}
		lines.push(
			`${JSON.stringify({
				id: `W${index}`,
				ts: "2027-01-01T00:00:00.000Z",
				source: "cli-workbench",
				type: "workbench.append_log",
				session: "f",
			})}\n`,
		);
	}
	appendFileSync(path, lines.join(""), "utf8");
	if (ledgerLineCount(path) !== targetLines)
		throw new Error("ledger line target mismatch");
}

function hashTree(root: string): string {
	const hash = createHash("sha256");
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			if (entry.name === ".git") continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile()) {
				hash.update(relative(root, path));
				hash.update("\0");
				hash.update(readFileSync(path));
				hash.update("\0");
			}
		}
	};
	walk(root);
	return hash.digest("hex");
}

function output(result: CliResult): string {
	return `${result.stdout}${result.stderr}`;
}

function createSession(root: string, theme = "limit fixture"): string {
	const result = runCli(root, [
		"n",
		theme,
		"-t",
		"synthetic",
		"--no-spec-required",
		"--reason",
		"fixture",
	]);
	if (result.rc !== 0) throw new Error(`new session failed: ${output(result)}`);
	const match = result.stdout.match(/session created: (\S+)/);
	if (!match) throw new Error(`missing session id: ${result.stdout}`);
	const session = match[1];
	if (session === undefined) throw new Error("missing session id");
	return session;
}

function startFixtureTask(root: string, session: string): void {
	const result = runCli(root, [
		"st",
		"--session",
		session,
		"--task-id",
		"T-01",
	]);
	if (result.rc !== 0) throw new Error(`start failed: ${output(result)}`);
}

function prepareLimitProject(
	label: string,
	command: "n" | "st" | "d" | "c" | "evidence",
	limit: "bytes" | "lines",
): { root: string; session: string } {
	const root = tempProject(label);
	const session = createSession(root);
	writeFileSync(join(root, "app.ts"), "export const value = 1;\n", "utf8");
	if (command !== "n" && command !== "st") startFixtureTask(root, session);
	if (command === "c") {
		const done = runCli(root, [
			"d",
			"--session",
			session,
			"--task-id",
			"T-01",
			"-x",
			"test -f app.ts",
		]);
		if (done.rc !== 0) throw new Error(`done setup failed: ${output(done)}`);
	}
	if (limit === "bytes")
		fillLedgerToBytes(root, EVENT_LEDGER_LIMITS.maxBytes - 20);
	else fillLedgerToLines(root, EVENT_LEDGER_LIMITS.maxLines);
	runCli(root, ["local-state", "rebuild"]);
	return { root, session };
}

function commandAtLimit(
	root: string,
	session: string,
	command: "n" | "st" | "d" | "c" | "evidence",
): CliResult {
	if (command === "n")
		return runCli(root, [
			"n",
			"at limit",
			"-t",
			"synthetic",
			"--no-spec-required",
			"--reason",
			"fixture",
			"--json",
		]);
	if (command === "st")
		return runCli(root, [
			"st",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--json",
		]);
	if (command === "d")
		return runCli(root, [
			"d",
			"--session",
			session,
			"--task-id",
			"T-01",
			"-x",
			"touch d-marker",
			"--json",
		]);
	if (command === "c")
		return runCli(root, ["c", "--session", session, "--json"]);
	return runCli(root, [
		"evidence",
		"--session",
		session,
		"--task-id",
		"T-01",
		"--command",
		"test -f app.ts",
		"--result",
		"passed",
		"--json",
	]);
}

function assertNearWarning(text: string): void {
	expect(text).toContain(NEAR_LIMIT_CODE);
	expect(
		text.split("\n").filter((line) => line.includes(NEAR_LIMIT_CODE)),
	).toHaveLength(1);
	expect(text).toContain(".afol/data/events/events.jsonl");
	expect(text).toContain("tell the owner");
	expect(text).toContain("docs/public/event-ledger-rotation-design.md");
	expect(text).toContain(ROTATION_ISSUE);
}

describe("event ledger near-limit warnings", () => {
	test("start is byte-for-byte quiet below 75% and warns at and above the byte threshold", () => {
		const byteThreshold = Math.floor(EVENT_LEDGER_LIMITS.maxBytes * 0.75);
		for (const [label, target, shouldWarn] of [
			["below", byteThreshold - 4096, false],
			["at", byteThreshold, true],
			["above", byteThreshold + 4096, true],
		] as const) {
			const root = tempProject(`start-byte-${label}`);
			try {
				const session = createSession(root, `start byte ${label}`);
				fillLedgerToBytes(root, target);
				const result = runCli(root, [
					"st",
					"--session",
					session,
					"--task-id",
					"T-01",
				]);
				expect(result.rc).toBe(0);
				if (shouldWarn) assertNearWarning(output(result));
				else expect(output(result)).not.toContain(NEAR_LIMIT_CODE);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});

	test("close is quiet below 75% and warns at and above the line threshold", () => {
		const lineThreshold = Math.floor(EVENT_LEDGER_LIMITS.maxLines * 0.75);
		for (const [label, target, shouldWarn] of [
			["below", lineThreshold - 20, false],
			["at", lineThreshold, true],
			["above", lineThreshold + 20, true],
		] as const) {
			const root = tempProject(`close-line-${label}`);
			try {
				const session = createSession(root, `close line ${label}`);
				startFixtureTask(root, session);
				writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
				const done = runCli(root, [
					"d",
					"--session",
					session,
					"--task-id",
					"T-01",
					"-x",
					"test -f app.ts",
				]);
				expect(done.rc).toBe(0);
				fillLedgerToLines(root, target);
				const result = runCli(root, ["c", "--session", session]);
				expect(result.rc).toBe(0);
				if (shouldWarn) assertNearWarning(output(result));
				else expect(output(result)).not.toContain(NEAR_LIMIT_CODE);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	}, 20_000);

	test("strict validation reports the stable JSON code at byte and line thresholds without failing", () => {
		const byteThreshold = Math.floor(EVENT_LEDGER_LIMITS.maxBytes * 0.75);
		const lineThreshold = Math.floor(EVENT_LEDGER_LIMITS.maxLines * 0.75);
		for (const [label, fill] of [
			["bytes", byteThreshold],
			["lines", lineThreshold],
		] as const) {
			const root = tempProject(`strict-${label}`);
			try {
				if (label === "bytes") fillLedgerToBytes(root, fill);
				else fillLedgerToLines(root, fill);
				const rebuild = runCli(root, ["local-state", "rebuild"]);
				expect(rebuild.rc).toBe(0);
				const result = runCli(root, ["v", "--strict", "--json"]);
				expect(result.rc).toBe(0);
				const parsed = JSON.parse(result.stdout) as {
					checks?: Array<{
						id: string;
						message: string;
						code?: string;
						warning?: string;
					}>;
				};
				const check = parsed.checks?.find(
					(candidate) => candidate.id === "event_ledger",
				);
				expect(check?.code).toBe(NEAR_LIMIT_CODE);
				expect(check?.warning).toContain(NEAR_LIMIT_CODE);
				expect(check?.warning).toContain(ROTATION_ISSUE);
				expect(check?.message).not.toContain(NEAR_LIMIT_CODE);
				const human = runCli(root, ["v", "--strict"]);
				expect(human.rc).toBe(0);
				expect(
					human.stdout
						.split("\n")
						.some((line) => line.startsWith(`warning: ${NEAR_LIMIT_CODE}:`)),
				).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});

	test("strict JSON remains byte-for-byte unchanged below 75%", () => {
		const root = tempProject("strict-below-repeat");
		try {
			const first = runCli(root, ["v", "--strict", "--json"]);
			const second = runCli(root, ["v", "--strict", "--json"]);
			expect(first.rc).toBe(0);
			expect(second.stdout).toBe(first.stdout);
			expect(first.stdout).not.toContain(NEAR_LIMIT_CODE);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("start and close JSON carry the stable warning code", () => {
		const root = tempProject("json-warning");
		try {
			const session = createSession(root, "json warning");
			writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
			fillLedgerToBytes(root, Math.floor(EVENT_LEDGER_LIMITS.maxBytes * 0.75));
			const start = runCli(root, [
				"st",
				"--session",
				session,
				"--task-id",
				"T-01",
				"--json",
			]);
			expect(start.rc).toBe(0);
			expect(start.stdout).toContain(`"${NEAR_LIMIT_CODE}`);
			expect(start.stdout).toContain(`"warning_codes":["${NEAR_LIMIT_CODE}"]`);
			const done = runCli(root, [
				"d",
				"--session",
				session,
				"--task-id",
				"T-01",
				"-x",
				"test -f app.ts",
			]);
			expect(done.rc).toBe(0);
			const close = runCli(root, ["c", "--session", session, "--json"]);
			expect(close.rc).toBe(0);
			expect(close.stdout).toContain(`"${NEAR_LIMIT_CODE}`);
			expect(close.stdout).toContain(`"warning_codes":["${NEAR_LIMIT_CODE}"]`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);
});

describe("event ledger hard-limit refusal atomicity", () => {
	for (const command of ["n", "st", "d", "c", "evidence"] as const) {
		for (const limit of ["bytes", "lines"] as const) {
			test(`${command} refuses a crossing ${limit} append before changing the tree`, () => {
				const prepared = prepareLimitProject(
					`${command}-${limit}`,
					command,
					limit,
				);
				try {
					const before = hashTree(prepared.root);
					const result = commandAtLimit(
						prepared.root,
						prepared.session,
						command,
					);
					expect(result.rc).toBe(2);
					expect(result.stderr).toBe("");
					const parsed = JSON.parse(result.stdout) as {
						error?: { code?: string; message?: string };
					};
					expect(parsed.error?.code).toBe(INSUFFICIENT_ROOM_CODE);
					const message = parsed.error?.message ?? "";
					expect(message).toContain(INSUFFICIENT_ROOM_CODE);
					expect(message).toContain("bytes");
					expect(message).toContain("lines");
					expect(message).toContain("nothing was changed");
					expect(message).toContain("tell the owner");
					expect(message).toContain(ROTATION_ISSUE);
					expect(message).not.toContain(NEAR_LIMIT_CODE);
					expect(output(result)).not.toContain("stack trace");
					if (command === "d")
						expect(existsSync(join(prepared.root, "d-marker"))).toBe(false);
					expect(hashTree(prepared.root)).toBe(before);
				} finally {
					rmSync(prepared.root, { recursive: true, force: true });
				}
			});
		}
	}
});

describe("event ledger room reserves", () => {
	type ReserveCommand = "st" | "evidence";
	const runReserveCommand = (
		root: string,
		session: string,
		command: ReserveCommand,
	): CliResult => {
		if (command === "st")
			return runCli(root, [
				"st",
				"--session",
				session,
				"--task-id",
				"T-01",
				"--json",
			]);
		return runCli(root, [
			"evidence",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--command",
			"test -f app.ts",
			"--result",
			"passed",
			"--json",
		]);
	};

	const expectReserveBoundary = (
		limit: "bytes" | "lines",
		kind: "new" | "finish",
		command: ReserveCommand,
		reserveBytes: number,
		reserveLines: number,
	): void => {
		for (const [label, free, expectedRc] of [
			["one before", 1, 0],
			["one after", -1, 2],
		] as const) {
			const root = tempProject(`${kind}-${limit}-reserve-${label}`);
			try {
				const session = createSession(root, `${kind} ${limit} reserve`);
				writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
				if (kind === "finish") startFixtureTask(root, session);
				if (limit === "bytes") {
					fillLedgerToBytes(
						root,
						EVENT_LEDGER_LIMITS.maxBytes - reserveBytes - free,
					);
				} else {
					fillLedgerToLines(
						root,
						EVENT_LEDGER_LIMITS.maxLines - reserveLines - free,
					);
				}
				const result = runReserveCommand(root, session, command);
				expect(result.rc).toBe(expectedRc);
				if (expectedRc === 2) {
					const parsed = JSON.parse(result.stdout) as {
						error?: { code?: string; message?: string };
					};
					expect(parsed.error?.code).toBe(INSUFFICIENT_ROOM_CODE);
					expect(parsed.error?.message).toContain("nothing was changed");
					expect(output(result)).not.toContain(NEAR_LIMIT_CODE);
				}
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	};

	test("new work byte and line reserves admit one unit before and refuse one unit after", () => {
		expectReserveBoundary("bytes", "new", "st", 256 * 1024, 1_000);
		expectReserveBoundary("lines", "new", "st", 256 * 1024, 1_000);
	}, 60_000);

	test("finishing work byte and line reserves admit one unit before and refuse one unit after", () => {
		expectReserveBoundary("bytes", "finish", "evidence", 16 * 1024, 64);
		expectReserveBoundary("lines", "finish", "evidence", 16 * 1024, 64);
	}, 60_000);

	test("an open session inside the new-work reserve finishes evidence, done and close, then strict passes", () => {
		const root = tempProject("finish-inside-reserve");
		try {
			const session = createSession(root, "finish inside reserve");
			writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
			startFixtureTask(root, session);
			fillLedgerToBytes(root, EVENT_LEDGER_LIMITS.maxBytes - 100_000);
			const evidence = runCli(root, [
				"evidence",
				"--session",
				session,
				"--task-id",
				"T-01",
				"--command",
				"test -f app.ts",
				"--result",
				"passed",
			]);
			expect(evidence.rc).toBe(0);
			const done = runCli(root, [
				"d",
				"--session",
				session,
				"--task-id",
				"T-01",
				"-x",
				"test -f app.ts",
			]);
			expect(done.rc).toBe(0);
			const close = runCli(root, ["c", "--session", session]);
			expect(close.rc).toBe(0);
			const strict = runCli(root, ["v", "--strict", "--json"]);
			expect(strict.rc).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	test("missing and empty ledgers still accept lifecycle work", () => {
		for (const mode of ["missing", "empty"] as const) {
			const root = tempProject(`${mode}-ledger`);
			try {
				const session = createSession(root, `${mode} ledger`);
				const path = ledgerPath(root);
				if (mode === "missing") rmSync(path, { force: true });
				else writeFileSync(path, "", "utf8");
				const result = runCli(root, [
					"st",
					"--session",
					session,
					"--task-id",
					"T-01",
				]);
				expect(result.rc).toBe(0);
				expect(existsSync(path)).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});
});

describe("event ledger batch room scaling", () => {
	const requiredBatchBytes = (tasks: number) =>
		Math.max(16 * 1024, tasks * 2 * 1_118);
	const requiredBatchLines = (tasks: number) => Math.max(64, tasks * 2 * 4);

	const createBatchSession = (root: string, tasks: number): string => {
		const args = [
			"n",
			`batch ${tasks}`,
			"--no-spec-required",
			"--reason",
			"fixture",
		];
		for (let index = 1; index <= tasks; index += 1)
			args.push("-t", `synthetic ${index}`);
		const created = runCli(root, args);
		if (created.rc !== 0)
			throw new Error(`batch new failed: ${output(created)}`);
		const session = created.stdout.match(/session created: (\S+)/)?.[1];
		if (!session) throw new Error(`missing batch session: ${created.stdout}`);
		const started = runCli(root, [
			"st",
			"--session",
			session,
			"--task-id",
			`T-01..T-${String(tasks).padStart(2, "0")}`,
		]);
		if (started.rc !== 0)
			throw new Error(`batch start failed: ${output(started)}`);
		return session;
	};

	for (const tasks of [2, 10, 100] as const) {
		for (const limit of ["bytes", "lines"] as const) {
			test(`batch ${tasks} admits one ${limit} before and refuses one after its scaled reserve`, () => {
				for (const [label, free, expectedRc] of [
					["one before", 1, 0],
					["one after", -1, 2],
				] as const) {
					const root = tempProject(`batch-${tasks}-${limit}-${label}`);
					try {
						const session = createBatchSession(root, tasks);
						writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
						if (limit === "bytes") {
							fillLedgerToBytes(
								root,
								EVENT_LEDGER_LIMITS.maxBytes - requiredBatchBytes(tasks) - free,
							);
						} else {
							fillLedgerToLines(
								root,
								EVENT_LEDGER_LIMITS.maxLines - requiredBatchLines(tasks) - free,
							);
						}
						const before = hashTree(root);
						const result = runCli(root, [
							"d",
							"--session",
							session,
							"--task-id",
							`T-01..T-${String(tasks).padStart(2, "0")}`,
							"-x",
							"test -f app.ts",
							"--json",
						]);
						expect(result.rc).toBe(expectedRc);
						if (expectedRc === 2) {
							const parsed = JSON.parse(result.stdout) as {
								error?: { code?: string };
							};
							expect(parsed.error?.code).toBe(INSUFFICIENT_ROOM_CODE);
							expect(hashTree(root)).toBe(before);
						}
					} finally {
						rmSync(root, { recursive: true, force: true });
					}
				}
			}, 120_000);
		}
	}

	for (const limit of ["bytes", "lines"] as const) {
		test(`quick-task refuses a full ${limit} ledger before changing the tree`, () => {
			const root = tempProject(`quick-task-${limit}-limit`);
			try {
				writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
				if (limit === "bytes")
					fillLedgerToBytes(root, EVENT_LEDGER_LIMITS.maxBytes - 20);
				else fillLedgerToLines(root, EVENT_LEDGER_LIMITS.maxLines);
				const before = hashTree(root);
				const result = runCli(root, [
					"quick-task",
					"at limit",
					"--command",
					"test -f app.ts",
					"--no-spec-required",
					"--reason",
					"fixture",
					"--json",
				]);
				expect(result.rc).toBe(2);
				const parsed = JSON.parse(result.stdout) as {
					error?: { code?: string };
				};
				expect(parsed.error?.code).toBe(INSUFFICIENT_ROOM_CODE);
				expect(hashTree(root)).toBe(before);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}, 30_000);
	}
});

describe("event ledger warning read cost", () => {
	// strace-instrumented CLI runs are slow under full-suite load on small
	// machines; the read-count assertions are deterministic, so this test gets
	// 30s instead of the default 5s timeout.
	test("start, close and strict do not add whole-ledger reads", () => {
		if (!existsSync("/usr/bin/strace")) return;
		const root = tempProject("read-count");
		try {
			writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
			const session = createSession(root, "read count");
			// Trace artifacts live outside the project: inside it they are
			// scanned into the files index, and because each run rewrites them
			// the index goes stale nondeterministically (observed as a strict
			// files_local_state_index failure under full-suite load).
			const traceDir = mkdtempSync(join(tmpdir(), "afol-readcount-io-"));
			const countReads = (args: string[]) => {
				const trace = join(traceDir, "strace.out");
				// Redirect stdout/stderr to real files: under load a pipe's read
				// end can vanish and the child's writes die with EPIPE, which
				// corrupts both the captured output and the exit status.
				const stdoutPath = join(traceDir, "strace.stdout.txt");
				const stderrPath = join(traceDir, "strace.stderr.txt");
				const stdoutFd = openSync(stdoutPath, "w");
				const stderrFd = openSync(stderrPath, "w");
				let result: ReturnType<typeof spawnSync>;
				try {
					result = spawnSync(
						"/usr/bin/strace",
						[
							"-f",
							"-yy",
							"-o",
							trace,
							"-e",
							"trace=openat,read,pread64,close,write",
							process.execPath,
							CLI,
							...args,
						],
						{ cwd: root, stdio: ["ignore", stdoutFd, stderrFd] },
					);
				} finally {
					closeSync(stdoutFd);
					closeSync(stderrFd);
				}
				const stdout = readFileSync(stdoutPath, "utf8");
				const stderr = readFileSync(stderrPath, "utf8");
				if ((result.status ?? 1) !== 0) {
					const kept = join(
						tmpdir(),
						`afol-readcount-failure-${Date.now()}-${args[0] ?? "cmd"}`,
					);
					mkdirSync(kept, { recursive: true });
					writeFileSync(join(kept, "strace.out"), readFileSync(trace, "utf8"));
					writeFileSync(
						join(kept, "stderr.txt"),
						`rc=${result.status}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
					);
					console.error(`read-count command failed; evidence kept at ${kept}`);
				}
				const text = readFileSync(trace, "utf8");
				const activeEpisodes = new Map<string, number>();
				const episodesWithData = new Set<number>();
				let nextEpisode = 0;
				for (const line of text.split("\n")) {
					const opened = line.match(
						/openat\(AT_FDCWD[^\n]*events\.jsonl", [^=]*= (\d+)</,
					);
					if (opened) {
						nextEpisode += 1;
						activeEpisodes.set(opened[1] as string, nextEpisode);
						continue;
					}
					const closed = line.match(/close\((\d+)</);
					if (closed) {
						activeEpisodes.delete(closed[1] as string);
						continue;
					}
					const dataRead =
						line.match(/read\((\d+)<[^>]*events\.jsonl>/) ??
						line.match(/pread64\((\d+)<[^>]*events\.jsonl>.*?, \d+, 0\)/);
					if (dataRead) {
						const episode = activeEpisodes.get(dataRead[1] as string);
						if (episode !== undefined) episodesWithData.add(episode);
					}
				}
				return {
					rc: result.status ?? 1,
					wholeReads: episodesWithData.size,
				};
			};
			expect(
				countReads(["st", "--session", session, "--task-id", "T-01"]),
			).toEqual({ rc: 0, wholeReads: 1 });
			expect(
				countReads([
					"d",
					"--session",
					session,
					"--task-id",
					"T-01",
					"-x",
					"test -f app.ts",
				]).rc,
			).toBe(0);
			expect(countReads(["c", "--session", session])).toEqual({
				rc: 0,
				wholeReads: 6,
			});
			expect(countReads(["v", "--strict", "--json"])).toEqual({
				rc: 0,
				wholeReads: 1,
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
});
