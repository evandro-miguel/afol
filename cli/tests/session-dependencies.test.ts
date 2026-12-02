import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSessionCommand } from "../commands/session";
import {
	runDoneCommand,
	runStartCommand,
	runTransitionCommand,
} from "../commands/workbench";
import { defaultOperationContext } from "../core/operation-context";
import { resolveSessionLockPath } from "../services/io/session-lock";
import {
	doneTask,
	newWorkstream,
	transitionTask,
} from "../services/workbench/lifecycle";
import { readSessionReadiness } from "../services/workbench/task-dependencies";

const roots: string[] = [];

function createRoot(name: string): string {
	const root = mkdtempSync(join(tmpdir(), `session-dependencies-${name}-`));
	roots.push(root);
	return root;
}

function createWorkstream(
	name: string,
	tasks: string[] = ["first task", "second task", "third task"],
) {
	const root = createRoot(name);
	const created = newWorkstream(root, name, {
		tasks,
		noSpecRequiredReason: "fixture",
	});
	return { root, created };
}

type CapturedIo = {
	stdout: string[];
	stderr: string[];
	io: {
		stdout: (message: string) => void;
		stderr: (message: string) => void;
	};
};

function captureIo(): CapturedIo {
	const stdout: string[] = [];
	const stderr: string[] = [];
	return {
		stdout,
		stderr,
		io: {
			stdout: (message) => stdout.push(message),
			stderr: (message) => stderr.push(message),
		},
	};
}

async function declareDependencies(
	root: string,
	session: string,
	taskId: string,
	dependencies: string[],
): Promise<{ code: number; output: CapturedIo }> {
	const output = captureIo();
	const code = await runSessionCommand(
		"depends",
		[
			"--session",
			session,
			"--task-id",
			taskId,
			"--depends-on",
			dependencies.join(","),
		],
		root,
		output.io,
		defaultOperationContext(),
	);
	return { code, output };
}

function stateBoardState(content: string, taskId: string): string {
	const row = content
		.split(/\r?\n/)
		.find((line) => line.trimStart().startsWith(`| ${taskId} |`));
	if (!row) throw new Error(`missing fixture row: ${taskId}`);
	return row.split("|")[2]?.trim() ?? "";
}

function setState(path: string, taskId: string, state: string): void {
	const content = readFileSync(path, "utf8");
	const lines = content.split(/\r?\n/);
	const index = lines.findIndex((line) =>
		line.trimStart().startsWith(`| ${taskId} |`),
	);
	if (index < 0) throw new Error(`missing fixture row: ${taskId}`);
	const cells = lines[index]?.split("|");
	if (!cells || cells.length < 4)
		throw new Error(`invalid fixture row: ${taskId}`);
	cells[2] = ` ${state} `;
	lines[index] = cells.join("|");
	writeFileSync(path, `${lines.join("\n")}`, "utf8");
}

afterEach(() => {
	while (roots.length > 0) {
		const root = roots.pop();
		if (root) rmSync(root, { recursive: true, force: true });
	}
});

describe("session task dependencies", () => {
	test("the supported command stores source-backed edges and lists readiness", async () => {
		const { root, created } = createWorkstream("ready-list");
		const declared = await declareDependencies(root, created.session, "T-02", [
			"T-01",
		]);
		expect(declared.code).toBe(0);
		expect(declared.output.stdout.join("\n")).toContain("blocked_by=T-01");
		expect(readFileSync(created.taskPath, "utf8")).toContain(
			"task blocked_by=T-01",
		);

		const lockPath = resolveSessionLockPath(root, created.session);
		expect(existsSync(lockPath)).toBe(false);
		const readiness = readSessionReadiness(root, created.session);
		expect(existsSync(lockPath)).toBe(false);
		expect(readiness.startable.map((task) => task.task_id)).toEqual([
			"T-01",
			"T-03",
		]);
		expect(readiness.resumable).toEqual([]);
		expect(readiness.blocked).toMatchObject([
			{
				task_id: "T-02",
				reason: "dependencies",
				blockers: [{ task_id: "T-01", state: "pending", reason: "not_done" }],
			},
		]);
		expect(readiness.execution_gate).toBe("not_assessed");

		const ready = captureIo();
		expect(
			await runSessionCommand(
				"ready",
				["-S", created.session, "-j"],
				root,
				ready.io,
			),
		).toBe(0);
		const payload = JSON.parse(ready.stdout[0] ?? "{}") as {
			data: { startable: Array<{ task_id: string }>; execution_gate: string };
		};
		expect(payload.data.startable.map((task) => task.task_id)).toEqual([
			"T-01",
			"T-03",
		]);
		expect(payload.data.execution_gate).toBe("not_assessed");

		const cleared = captureIo();
		expect(
			await runSessionCommand(
				"depends",
				["-S", created.session, "-T", "T-02", "--clear-dependencies"],
				root,
				cleared.io,
			),
		).toBe(0);
		expect(readFileSync(created.taskPath, "utf8")).not.toContain(
			"blocked_by=T-01",
		);
		transitionTask(root, {
			session: created.session,
			taskId: "T-03",
			state: "in_progress",
		});
		expect(
			readSessionReadiness(root, created.session).resumable.map(
				(task) => task.task_id,
			),
		).toEqual(["T-03"]);
	});

	test("native ready continuation pages each classification through the final task", async () => {
		const { root, created } = createWorkstream(
			"readiness-pages",
			Array.from({ length: 53 }, (_, index) => `task ${index + 1}`),
		);
		const ids = Array.from(
			{ length: 53 },
			(_, index) => `T-${String(index + 1).padStart(2, "0")}`,
		);
		for (const id of ids.slice(13, 27))
			setState(created.taskPath, id, "in_progress");
		for (const id of ids.slice(27, 40))
			setState(created.taskPath, id, "abandoned");

		for (const id of ids.slice(40)) {
			expect(
				(await declareDependencies(root, created.session, id, ["T-01"])).code,
			).toBe(0);
		}

		const cli = (...args: string[]) => {
			const result = spawnSync(
				process.execPath,
				[join(import.meta.dir, "..", "main.ts"), ...args],
				{
					cwd: root,
					encoding: "utf8",
				},
			);
			expect(result.status, result.stderr + result.stdout).toBe(0);
			return result.stdout;
		};
		writeFileSync(
			join(root, ".afol", "config.json"),
			JSON.stringify({ schema_version: 1, project: { name: "pages" } }),
		);
		mkdirSync(join(root, ".agents"), { recursive: true });
		writeFileSync(
			join(root, ".agents", "lock.json"),
			JSON.stringify({ schema_version: 1, locked: true }),
		);
		const args = ["ss", "ready", "-S", created.session];
		const first = JSON.parse(cli(...args, "-j")).data;
		expect(first).toMatchObject({
			offset: 0,
			omitted: 5,
			next_offset: 12,
			execution_gate: "not_assessed",
		});
		expect(first.startable).toHaveLength(12);
		expect(first.resumable).toHaveLength(12);
		expect(first.terminal).toHaveLength(12);
		expect(first.blocked).toHaveLength(12);
		expect(first.next_command).toBe(
			`afol ss ready -S ${created.session} --offset 12 -j`,
		);
		expect(cli(...args)).toContain(
			`next page: afol ss ready -S ${created.session} --offset 12`,
		);

		const last = JSON.parse(
			cli(...first.next_command.split(" ").slice(1)),
		).data;
		expect(last).toMatchObject({
			offset: 12,
			omitted: 0,
			next_offset: null,
			next_command: null,
			startable: [{ task_id: "T-13" }],
			resumable: [{ task_id: "T-26" }, { task_id: "T-27" }],
			blocked: [
				{
					task_id: "T-53",
					blockers: [{ task_id: "T-01", state: "pending", reason: "not_done" }],
				},
			],
			terminal: [{ task_id: "T-40" }],
			execution_gate: "not_assessed",
		});
		expect(cli(...args, "--offset", "12")).not.toContain("next page:");
	});

	test("start blocks unresolved and abandoned prerequisites, then accepts done", async () => {
		const { root, created } = createWorkstream("start-prerequisite");
		await declareDependencies(root, created.session, "T-02", ["T-01"]);
		const originalError = spyOn(console, "error").mockImplementation(() => {});
		const originalLog = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(
				await runStartCommand(["--session", created.session, "T-02"], root),
			).toBe(2);
			expect(
				stateBoardState(readFileSync(created.taskPath, "utf8"), "T-02"),
			).toBe("pending");

			expect(
				await runTransitionCommand(
					[
						"--session",
						created.session,
						"--task-id",
						"T-02",
						"--state",
						"in_progress",
					],
					root,
				),
			).toBe(2);
			expect(
				stateBoardState(readFileSync(created.taskPath, "utf8"), "T-02"),
			).toBe("pending");

			const verificationMarker = join(root, "pending-done-verifier-ran");
			const verifierPath = join(root, "pending-done-verifier.ts");
			writeFileSync(
				verifierPath,
				`await Bun.write(${JSON.stringify(verificationMarker)}, "ran");`,
			);
			expect(
				await runDoneCommand(
					[
						"--session",
						created.session,
						"T-02",
						"--test",
						`bun ${verifierPath}`,
					],
					root,
				),
			).toBe(2);
			expect(existsSync(verificationMarker)).toBe(false);
			expect(readFileSync(created.evidencePath, "utf8")).toBe("");

			transitionTask(root, {
				session: created.session,
				taskId: "T-01",
				state: "abandoned",
				reason: "fixture abandoned",
			});
			const abandonedReadiness = readSessionReadiness(root, created.session);
			expect(abandonedReadiness.terminal).toMatchObject([
				{ task_id: "T-01", state: "abandoned" },
			]);
			expect(abandonedReadiness.blocked[0]?.blockers).toEqual([
				{ task_id: "T-01", state: "abandoned", reason: "abandoned" },
			]);
			expect(
				await runStartCommand(["--session", created.session, "T-02"], root),
			).toBe(2);
			expect(originalError).toHaveBeenCalledWith(
				expect.stringContaining("prerequisite T-01 is abandoned"),
			);

			setState(created.taskPath, "T-01", "done");
			expect(
				readSessionReadiness(root, created.session).startable.map(
					(task) => task.task_id,
				),
			).toContain("T-02");
			expect(
				await runStartCommand(["--session", created.session, "T-02"], root),
			).toBe(0);
			expect(
				stateBoardState(readFileSync(created.taskPath, "utf8"), "T-02"),
			).toBe("in_progress");
		} finally {
			originalError.mockRestore();
			originalLog.mockRestore();
		}
	});

	test("batch start rejects before any selected task changes", async () => {
		const { root, created } = createWorkstream("batch-preflight");
		await declareDependencies(root, created.session, "T-02", ["T-03"]);
		const originalError = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(
				await runStartCommand(
					["--session", created.session, "T-01,T-02"],
					root,
				),
			).toBe(2);
		} finally {
			originalError.mockRestore();
		}
		const content = readFileSync(created.taskPath, "utf8");
		expect(stateBoardState(content, "T-01")).toBe("pending");
		expect(stateBoardState(content, "T-02")).toBe("pending");
	});

	test("the supported command rejects missing prerequisites and cycles without writing", async () => {
		const { root, created } = createWorkstream("invalid-graph");
		const original = readFileSync(created.taskPath, "utf8");
		const missing = await declareDependencies(root, created.session, "T-01", [
			"T-99",
		]);
		expect(missing.code).toBe(2);
		expect(missing.output.stderr.join("\n")).toContain(
			"depends on missing task T-99",
		);
		expect(readFileSync(created.taskPath, "utf8")).toBe(original);

		expect(
			(await declareDependencies(root, created.session, "T-01", ["T-02"])).code,
		).toBe(0);
		const cycle = await declareDependencies(root, created.session, "T-02", [
			"T-01",
		]);
		expect(cycle.code).toBe(2);
		expect(cycle.output.stderr.join("\n")).toContain("Task dependency cycle");
		expect(readFileSync(created.taskPath, "utf8")).not.toContain(
			"task blocked_by=T-01",
		);
		expect(readSessionReadiness(root, created.session).blocked).toHaveLength(1);
	});

	test("terminal dependency edits and direct completion with unmet prerequisites preserve the board", async () => {
		const { root, created } = createWorkstream("terminal-graph");
		await declareDependencies(root, created.session, "T-03", ["T-01"]);
		const before = readFileSync(created.taskPath, "utf8");
		expect(() =>
			doneTask(root, { session: created.session, taskId: "T-03" }),
		).toThrow(/depend|prerequisite|blocked/i);
		expect(readFileSync(created.taskPath, "utf8")).toBe(before);
		transitionTask(root, {
			session: created.session,
			taskId: "T-02",
			state: "abandoned",
			reason: "cancelled by producer",
		});
		const terminal = readFileSync(created.taskPath, "utf8");
		const changed = await declareDependencies(root, created.session, "T-02", [
			"T-01",
		]);
		expect(changed.code).toBe(2);
		expect(changed.output.stderr.join(" ")).toContain("terminal task");
		expect(readFileSync(created.taskPath, "utf8")).toBe(terminal);
	});

	test("a malformed State Board row only blocks the tasks that depend on it", async () => {
		const { root, created } = createWorkstream("malformed-row");
		await declareDependencies(root, created.session, "T-03", ["T-02"]);
		const lines = readFileSync(created.taskPath, "utf8").split("\n");
		const index = lines.findIndex((line) => line.startsWith("| T-02 |"));
		lines.splice(index + 1, 0, "| T-02a | pending | agent | legacy subtask |");
		writeFileSync(
			created.taskPath,
			lines
				.join("\n")
				.replace(
					/\| T-03 \|([^\n]*)blocked_by=T-02/,
					"| T-03 |$1blocked_by=T-02,T-1",
				),
		);
		const originalLog = spyOn(console, "log").mockImplementation(() => {});
		const originalError = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(
				await runStartCommand(["--session", created.session, "T-01"], root),
			).toBe(0);
			expect(
				await runStartCommand(["--session", created.session, "T-03"], root),
			).toBe(2);
			expect(originalError).toHaveBeenCalledWith(
				expect.stringContaining(
					`Cannot start task T-03: Task T-03 has an invalid blocked_by declaration. Change the declaration with afol ss depends -S ${created.session} -T T-03`,
				),
			);
		} finally {
			originalLog.mockRestore();
			originalError.mockRestore();
		}
		const readiness = readSessionReadiness(root, created.session);
		expect(readiness.resumable.map((task) => task.task_id)).toEqual(["T-01"]);
		expect(readiness.blocked).toMatchObject([
			{ task_id: "T-03", reason: "invalid_dependencies" },
		]);
	});

	test("an unmet prerequisite at completion names the operation and the repair command", async () => {
		const { root, created } = createWorkstream("complete-verb");
		await declareDependencies(root, created.session, "T-03", ["T-01"]);
		expect(() =>
			doneTask(root, { session: created.session, taskId: "T-03" }),
		).toThrow(
			`Cannot complete task T-03: prerequisite T-01 is not done (currently pending). Finish T-01 first, or change the declaration with afol ss depends -S ${created.session} -T T-03 --depends-on <task-ids> or --clear-dependencies.`,
		);
	});

	test("existing tasks without declarations retain normal start behavior", async () => {
		const { root, created } = createWorkstream("legacy-start", ["one task"]);
		const originalLog = spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(
				await runStartCommand(["--session", created.session, "T-01"], root),
			).toBe(0);
		} finally {
			originalLog.mockRestore();
		}
		expect(
			stateBoardState(readFileSync(created.taskPath, "utf8"), "T-01"),
		).toBe("in_progress");
	});
});
