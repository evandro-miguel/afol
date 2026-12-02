import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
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
import { pathToFileURL } from "node:url";
import { runSessionCommand } from "../commands/session";
import { runStatusCommand } from "../commands/status";
import {
	agentOperationContext,
	defaultOperationContext,
	isActionAllowed,
	resolveCanonicalAction,
} from "../core/operation-context";
import { formatCommandHelp } from "../help";
import { kernelRegistry } from "../registry";
import { resolveCommand } from "../router";
import {
	closeSession,
	completeObservedTask,
	completeObservedTasks,
	doneTask,
	recordEvidence,
	sessionPaths,
	startTask,
	taskAttemptSnapshot,
	transitionTask,
} from "../services/workbench/lifecycle";
import { PendingCriteriaError } from "../services/workbench/plan-completion";
import {
	acceptPendingPlanCriterion,
	addPendingPlanCriterion,
	dropPendingCriteriaForTask,
	PLAN_HISTORY_ANCHOR_FILE,
	planCriteriaForCompletion,
	readSessionPlan,
	transferPendingPlanCriterion,
} from "../services/workbench/session-plan";

import { verifyWorkbenchTasks } from "../services/workbench/verify";

const KERNEL_PATH = join(import.meta.dir, "..", "main.ts");
const SESSION = "261201_1200_plan_amend";
const PLAN_MODULE = pathToFileURL(
	join(import.meta.dir, "../services/workbench/session-plan.ts"),
).href;

type CapturedIo = {
	stdout: string[];
	stderr: string[];
	io: {
		stdout: (message: string) => void;
		stderr: (message: string) => void;
	};
};

type TransferRequest = {
	session: string;
	criterion: string;
	fromTask: string;
	toTask: string;
	expectedPreviousHash: string;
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

function createRoot(name: string): string {
	const root = mkdtempSync(join(tmpdir(), `session-plan-${name}-`));
	mkdirSync(join(root, ".agents"), { recursive: true });
	writeFileSync(
		join(root, ".agents", "config.json"),
		JSON.stringify({ schema_version: 1, project: { name: `plan-${name}` } }),
		"utf8",
	);
	writeFileSync(
		join(root, ".agents", "lock.json"),
		JSON.stringify({ schema_version: 1, locked: true }),
		"utf8",
	);
	return root;
}

function createSessionFixture(
	root: string,
	options: {
		session?: string;
		criteria?: readonly string[];
		taskTwoState?: string;
		closed?: boolean;
	} = {},
): {
	session: string;
	planPath: string;
	taskPath: string;
	evidencePath: string;
} {
	const session = options.session ?? SESSION;
	const sessionDir = join(root, ".afol", "wb", session);
	mkdirSync(sessionDir, { recursive: true });
	const taskPath = join(sessionDir, `${session}_task_01.md`);
	const evidencePath = join(sessionDir, ".evidence.jsonl");
	const closedFields = options.closed
		? [
				'status: "closed"',
				'created_at: "2026-12-01T12:00:00.000Z"',
				'updated_at: "2026-12-01T12:00:00.000Z"',
				'closed_at: "2026-12-01T12:00:00.000Z"',
			]
		: [
				'status: "in_progress"',
				'created_at: "2026-12-01T12:00:00.000Z"',
				'updated_at: "2026-12-01T12:00:00.000Z"',
			];
	writeFileSync(
		taskPath,
		[
			"---",
			'doc_type: "workbench_task"',
			`id: ${JSON.stringify(`${session}_task_01`)}`,
			`session_id: ${JSON.stringify(session)}`,
			...closedFields,
			"---",
			"",
			"# Tasks",
			"",
			"## State Board",
			"",
			"| Task | State | Owner | Notes |",
			"|------|-------|-------|-------|",
			"| T-01 | pending | planner | implementation |",
			`| T-02 | ${options.taskTwoState ?? "pending"} | reviewer | review |`,
			"",
		].join("\n"),
		"utf8",
	);
	const planPath = join(sessionDir, `${session}_plan_01.md`);
	const criterionRows = (options.criteria ?? []).map(
		(criterion) => `- [ ] T-01: ${criterion}`,
	);
	writeFileSync(
		planPath,
		[
			"---",
			'doc_type: "workbench_plan"',
			`id: ${JSON.stringify(`${session}_plan_01`)}`,
			`session_id: ${JSON.stringify(session)}`,
			'created_at: "2026-12-01T12:00:00.000Z"',
			'updated_at: "2026-12-01T12:00:00.000Z"',
			"---",
			"",
			"# Plan: review",
			"",
			"## Execution Plan",
			"",
			"- T-01: implement the change",
			"- T-02: review the result",
			...(criterionRows.length > 0
				? ["", "## Pending Criteria", "", ...criterionRows]
				: []),
			"",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		evidencePath,
		'{"id":"existing-evidence","task_id":"T-01","created_at":"2026-12-01T12:00:00.000Z","command":"existing check","result":"passed"}\n',
		"utf8",
	);
	return { session, planPath, taskPath, evidencePath };
}

function runCliNew(root: string, theme: string, tasks: readonly string[]) {
	const args = [KERNEL_PATH, "new", theme];
	for (const task of tasks) args.push("--task", task);
	args.push(
		"--no-spec-required",
		"--reason",
		"isolated test fixture",
		"--json",
	);
	return spawnSync(process.execPath, args, {
		cwd: root,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "/usr/bin",
			HOME: tmpdir(),
			TMPDIR: tmpdir(),
		},
	});
}

function runTransferChild(
	root: string,
	request: TransferRequest,
): Promise<{ ok: boolean; code?: string; result?: { status: string } }> {
	const script = [
		`import { transferPendingPlanCriterion } from ${JSON.stringify(PLAN_MODULE)};`,
		`const root = ${JSON.stringify(root)};`,
		`const request = ${JSON.stringify(request)};`,
		"try {",
		"  const result = transferPendingPlanCriterion(root, request);",
		"  console.log(JSON.stringify({ ok: true, result }));",
		"} catch (error) {",
		"  console.log(JSON.stringify({ ok: false, code: error.code ?? null }));",
		"  process.exitCode = 1;",
		"}",
	].join("\n");
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--eval", script], {
			cwd: root,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				PATH: process.env.PATH ?? "/usr/bin",
				HOME: tmpdir(),
				TMPDIR: tmpdir(),
			},
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", reject);
		child.on("close", () => {
			try {
				resolve(
					JSON.parse(stdout.trim()) as {
						ok: boolean;
						code?: string;
						result?: { status: string };
					},
				);
			} catch {
				reject(new Error(`plan amendment child returned no result: ${stderr}`));
			}
		});
	});
}

describe("native session plan amendments", () => {
	test("rejects malformed history and over-limit results before writing", () => {
		for (const [name, preparePlan, criterion, message] of [
			[
				"history-marker",
				(plan: string) => plan,
				"<!-- /afol:session-plan-history:v1 -->",
				"no HTML comment markers",
			],
			[
				"byte-limit",
				(plan: string) =>
					`${plan}${"x".repeat(999_500 - Buffer.byteLength(plan))}`,
				"Review",
				"amendment exceeds the safe source limits",
			],
		] as const) {
			const root = createRoot(name);
			const fixture = createSessionFixture(root);
			try {
				const prepared = preparePlan(readFileSync(fixture.planPath, "utf8"));
				writeFileSync(fixture.planPath, prepared, "utf8");
				const before = readFileSync(fixture.planPath, "utf8");
				const hash = readSessionPlan(root, fixture.session).plan_hash;
				expect(() =>
					addPendingPlanCriterion(root, {
						session: fixture.session,
						criterion,
						toTask: "T-01",
						expectedPreviousHash: hash,
					}),
				).toThrow(message);
				expect(readFileSync(fixture.planPath, "utf8")).toBe(before);
				expect(readSessionPlan(root, fixture.session).plan_hash).toBe(hash);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});

	test("adds then transfers pending criteria in a CLI-created session and exposes resumption history", async () => {
		const root = createRoot("cli-created");
		try {
			const created = runCliNew(root, "review-follow-up", [
				"implementation",
				"visual review",
			]);
			expect(created.status).toBe(0);
			const newEnvelope = JSON.parse(created.stdout) as {
				ok: boolean;
				data: {
					session: string;
					planPath: string;
					taskPath: string;
					evidencePath: string;
				};
			};
			expect(newEnvelope.ok).toBe(true);
			const session = newEnvelope.data.session;
			const initial = readSessionPlan(root, session);
			expect(initial.revision).toBe(0);
			expect(initial.pending_criteria).toEqual([]);
			const taskBefore = readFileSync(newEnvelope.data.taskPath, "utf8");
			const evidenceBefore = readFileSync(
				newEnvelope.data.evidencePath,
				"utf8",
			);

			const addIo = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					[
						"amend",
						"--session",
						session,
						"--add-criterion",
						"Visual review",
						"--to-task",
						"T-01",
						"--expected-previous-hash",
						initial.plan_hash,
						"--json",
					],
					root,
					addIo.io,
					defaultOperationContext(),
				),
			).toBe(0);
			const added = JSON.parse(addIo.stdout[0] ?? "{}") as {
				data: { plan_hash: string; status: string; evidence_written: false };
			};
			expect(added.data).toMatchObject({
				status: "amended",
				evidence_written: false,
			});

			const transferIo = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					[
						"amend",
						"--session",
						session,
						"--criterion",
						"Visual review",
						"--from-task",
						"T-01",
						"--to-task",
						"T-02",
						"--expected-previous-hash",
						added.data.plan_hash,
						"--json",
					],
					root,
					transferIo.io,
					defaultOperationContext(),
				),
			).toBe(0);
			const transferred = JSON.parse(transferIo.stdout[0] ?? "{}") as {
				data: {
					revision: number;
					amendments: Array<{
						action: string;
						from_task: string | null;
						to_task: string;
					}>;
				};
			};
			expect(transferred.data.revision).toBe(2);
			expect(transferred.data.amendments.map((entry) => entry.action)).toEqual([
				"add_pending_criterion",
				"transfer_pending_criterion",
			]);
			expect(transferred.data.amendments[0]).toMatchObject({
				from_task: null,
				to_task: "T-01",
			});
			expect(transferred.data.amendments[1]).toMatchObject({
				from_task: "T-01",
				to_task: "T-02",
			});
			const scopedStatus = captureIo();
			const resumeCommand = `afol s -S ${session} -T T-01 -j`;
			expect(
				runStatusCommand(
					root,
					resumeCommand.split(" ").slice(2),
					scopedStatus.io,
				),
			).toBe(0);
			const implicitStatus = captureIo();
			expect(
				runStatusCommand(root, ["-T", "T-01", "-j"], implicitStatus.io),
			).toBe(0);
			for (const status of [scopedStatus, implicitStatus]) {
				expect(JSON.parse(status.stdout[0] ?? "{}").data).toMatchObject({
					status: "pending",
					task: "T-01",
					plan: {
						transfers: [
							{ criterion: "Visual review", to_task: "T-02", revision: 2 },
						],
					},
				});
			}
			expect(readFileSync(newEnvelope.data.taskPath, "utf8")).toBe(taskBefore);
			expect(readFileSync(newEnvelope.data.evidencePath, "utf8")).toBe(
				evidenceBefore,
			);

			expect(transferred.data).toHaveProperty("next_command", resumeCommand);

			const showIo = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					["show", "--session", session, "--json"],
					root,
					showIo.io,
					defaultOperationContext(),
				),
			).toBe(0);
			const shown = JSON.parse(showIo.stdout[0] ?? "{}") as {
				data: {
					pending_criteria: Array<{
						task_id: string;
						criterion: string;
						status: string;
					}>;
				};
			};
			expect(shown.data.pending_criteria).toEqual([
				{ task_id: "T-02", criterion: "Visual review", status: "pending" },
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("accepts a pending criterion only with a current successful receipt and trusted local context", async () => {
		const root = createRoot("acceptance");
		try {
			const created = runCliNew(root, "criterion-acceptance", [
				"implementation",
			]);
			expect(created.status).toBe(0);
			const envelope = JSON.parse(created.stdout) as {
				data: {
					session: string;
					taskPath: string;
					planPath: string;
					evidencePath: string;
				};
			};
			const { session, taskPath, planPath, evidencePath } = envelope.data;
			const initial = readSessionPlan(root, session);
			const add = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					[
						"amend",
						"--session",
						session,
						"--add-criterion",
						"Acceptance gate",
						"--to-task",
						"T-01",
						"--expected-previous-hash",
						initial.plan_hash,
					],
					root,
					add.io,
					defaultOperationContext(),
				),
			).toBe(0);
			const amended = readSessionPlan(root, session);
			startTask(root, { session, taskId: "T-01" });
			transitionTask(root, {
				session,
				taskId: "T-01",
				state: "implemented_untested",
			});
			transitionTask(root, {
				session,
				taskId: "T-01",
				state: "tested_needs_spec_validation",
			});
			const evidence = recordEvidence(root, {
				session,
				taskId: "T-01",
				command: "bun test cli/tests/session-plan.test.ts",
				result: "passed",
				exitCode: 0,
				provenance: "observed",
			});
			const taskBeforeAcceptance = readFileSync(taskPath, "utf8");
			const evidenceBeforeAcceptance = readFileSync(evidencePath, "utf8");
			const args = [
				"amend",
				"--session",
				session,
				"--accept-criterion",
				"Acceptance gate",
				"--to-task",
				"T-01",
				"--evidence",
				evidence.id,
				"--expected-previous-hash",
				amended.plan_hash,
				"--json",
			];
			const denied = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					args,
					root,
					denied.io,
					agentOperationContext(),
				),
			).toBe(2);
			expect(JSON.parse(denied.stdout[0] ?? "{}")).toMatchObject({
				ok: false,
				error: { code: "SESSION_APPROVAL_REQUIRED" },
			});
			expect(readSessionPlan(root, session).plan_hash).toBe(amended.plan_hash);

			const acceptedIo = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					args,
					root,
					acceptedIo.io,
					defaultOperationContext(),
				),
			).toBe(0);
			const accepted = JSON.parse(acceptedIo.stdout[0] ?? "{}") as {
				data: {
					status: string;
					pending_criteria: unknown[];
					amendments: Array<Record<string, unknown>>;
				};
			};
			expect(accepted.data.status).toBe("amended");
			expect(accepted.data.pending_criteria).toEqual([]);
			expect(accepted.data.amendments.at(-1)).toMatchObject({
				action: "accept_pending_criterion",
				criterion: "Acceptance gate",
				from_task: null,
				to_task: "T-01",
				evidence_id: evidence.id,
			});
			expect(readFileSync(taskPath, "utf8")).toBe(taskBeforeAcceptance);
			expect(readFileSync(evidencePath, "utf8")).toBe(evidenceBeforeAcceptance);
			expect(readFileSync(planPath, "utf8")).toContain(
				"- [x] T-01: Acceptance gate",
			);
			expect(
				planCriteriaForCompletion(readFileSync(planPath, "utf8")),
			).toMatchObject({
				integrity: "current",
				pending_criteria: [],
			});

			const replayIo = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					args,
					root,
					replayIo.io,
					defaultOperationContext(),
				),
			).toBe(0);
			expect(JSON.parse(replayIo.stdout[0] ?? "{}")).toMatchObject({
				data: { status: "replayed", revision: 2 },
			});
			expect(readFileSync(taskPath, "utf8")).toBe(taskBeforeAcceptance);
			expect(readFileSync(evidencePath, "utf8")).toBe(evidenceBeforeAcceptance);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rejects missing, declared, mismatched-task, and stale-attempt evidence for acceptance", () => {
		const root = createRoot("invalid-acceptance");
		const fixture = createSessionFixture(root, { criteria: ["Visual review"] });
		const plan = readSessionPlan(root, fixture.session);
		const request = {
			session: fixture.session,
			criterion: "Visual review",
			toTask: "T-01",
			expectedPreviousHash: plan.plan_hash,
		};
		try {
			const missing = { ...request, evidenceId: "missing-receipt" };
			expect(() => acceptPendingPlanCriterion(root, missing)).toThrow(
				/evidence receipt not found/,
			);
			expect(() =>
				acceptPendingPlanCriterion(root, {
					...request,
					evidenceId: "existing-evidence",
				}),
			).toThrow(/not a successful receipt/);

			const validReceipt = {
				id: "review-receipt",
				task_id: "T-02",
				created_at: "2026-12-01T12:00:00.000Z",
				command: "bun test",
				result: "passed",
				provenance: "observed",
				exit_code: 0,
				attempt: 0,
			};
			writeFileSync(
				fixture.evidencePath,
				`${JSON.stringify(validReceipt)}\n`,
				"utf8",
			);
			expect(() =>
				acceptPendingPlanCriterion(root, {
					...request,
					evidenceId: "review-receipt",
				}),
			).toThrow(/not a successful receipt/);

			writeFileSync(
				fixture.evidencePath,
				`${JSON.stringify({ ...validReceipt, task_id: "T-01", attempt: 1 })}\n`,
				"utf8",
			);
			expect(() =>
				acceptPendingPlanCriterion(root, {
					...request,
					evidenceId: "review-receipt",
				}),
			).toThrow(/not a successful receipt/);
			expect(readSessionPlan(root, fixture.session).pending_criteria).toEqual([
				{ task_id: "T-01", criterion: "Visual review", status: "pending" },
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("supports lock-free read snapshots, explicit-session policy, and help discovery", async () => {
		const root = createRoot("read-only");
		const fixture = createSessionFixture(root);
		try {
			const locks = join(root, ".afol", "wb", ".locks");
			expect(existsSync(locks)).toBe(false);
			expect(readSessionPlan(root, fixture.session).plan_hash).toMatch(
				/^[a-f0-9]{64}$/,
			);
			expect(existsSync(locks)).toBe(false);

			const showPolicy = resolveCanonicalAction({
				kind: "subcommand",
				group: "session",
				action: "plan",
				args: ["show", "--session", fixture.session],
			});
			const amendPolicy = resolveCanonicalAction({
				kind: "subcommand",
				group: "session",
				action: "plan",
				args: ["amend", "--add-criterion"],
			});
			expect(showPolicy).toMatchObject({
				action: "session.plan.show",
				sideEffect: "read",
			});
			expect(amendPolicy).toMatchObject({
				action: "session.plan.amend",
				sideEffect: "write",
			});
			expect(isActionAllowed(agentOperationContext(), showPolicy)).toBe(true);
			expect(isActionAllowed(agentOperationContext(), amendPolicy)).toBe(false);
			expect(
				resolveCommand([
					"session",
					"plan",
					"show",
					"--session",
					fixture.session,
				]),
			).toEqual({
				kind: "subcommand",
				group: "session",
				action: "plan",
				args: ["show", "--session", fixture.session],
			});
			expect(formatCommandHelp("session", kernelRegistry)).toContain(
				"plan show --session <id> [--json]",
			);

			const missing = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					["show", "--json"],
					root,
					missing.io,
					defaultOperationContext(),
				),
			).toBe(2);
			expect(JSON.parse(missing.stdout[0] ?? "{}")).toMatchObject({
				ok: false,
				error: { code: "SESSION_PARSE_ERROR" },
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rejects stale hashes and detects later direct edits without overwriting bytes", () => {
		const root = createRoot("stale");
		const fixture = createSessionFixture(root, { criteria: ["Visual review"] });
		try {
			const before = readSessionPlan(root, fixture.session);
			const request: TransferRequest = {
				session: fixture.session,
				criterion: "Visual review",
				fromTask: "T-01",
				toTask: "T-02",
				expectedPreviousHash: "0".repeat(64),
			};
			expect(() => transferPendingPlanCriterion(root, request)).toThrow(
				/stale session plan hash/,
			);
			expect(readFileSync(fixture.planPath, "utf8")).toContain(
				"T-01: Visual review",
			);

			const editPath = fixture.planPath;
			const externallyEdited = readFileSync(editPath, "utf8").replace(
				"# Plan: review",
				"# Plan: review with a direct edit",
			);
			writeFileSync(editPath, externallyEdited, "utf8");
			const afterEdit = readSessionPlan(root, fixture.session);
			request.expectedPreviousHash = before.plan_hash;
			expect(() => transferPendingPlanCriterion(root, request)).toThrow(
				/stale session plan hash/,
			);
			expect(readFileSync(editPath, "utf8")).toBe(externallyEdited);
			expect(afterEdit.integrity).toBe("current");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("detects manual criteria edits after an amendment and rejects closed or terminal destinations", () => {
		const root = createRoot("conflicts");
		const amended = createSessionFixture(root, { criteria: ["Visual review"] });
		const closedRoot = createRoot("closed");
		const closed = createSessionFixture(closedRoot, {
			closed: true,
			criteria: ["Visual review"],
		});
		const terminalRoot = createRoot("terminal");
		const terminal = createSessionFixture(terminalRoot, {
			criteria: ["Visual review"],
			taskTwoState: "done",
		});
		try {
			const initial = readSessionPlan(root, amended.session);
			const request: TransferRequest = {
				session: amended.session,
				criterion: "Visual review",
				fromTask: "T-01",
				toTask: "T-02",
				expectedPreviousHash: initial.plan_hash,
			};
			const result = transferPendingPlanCriterion(root, request);
			const raw = readFileSync(amended.planPath, "utf8");
			writeFileSync(
				amended.planPath,
				raw.replace("- [ ] T-02: Visual review", "- [x] T-02: Visual review"),
				"utf8",
			);
			expect(readSessionPlan(root, amended.session).integrity).toBe("diverged");
			const replay = { ...request, expectedPreviousHash: initial.plan_hash };
			expect(transferPendingPlanCriterion(root, replay).status).toBe(
				"replayed",
			);
			expect(() =>
				addPendingPlanCriterion(root, {
					session: amended.session,
					criterion: "Another review",
					toTask: "T-01",
					expectedPreviousHash: readSessionPlan(root, amended.session)
						.plan_hash,
				}),
			).toThrow(
				/session plan diverged: criterion "Visual review" for T-02 is marked complete/,
			);
			expect(result.status).toBe("amended");

			const closedPlan = readSessionPlan(closedRoot, closed.session);
			expect(() =>
				transferPendingPlanCriterion(closedRoot, {
					session: closed.session,
					criterion: "Visual review",
					fromTask: "T-01",
					toTask: "T-02",
					expectedPreviousHash: closedPlan.plan_hash,
				}),
			).toThrow("Session 261201_1200_plan_amend is closed.");

			const terminalPlan = readSessionPlan(terminalRoot, terminal.session);
			expect(() =>
				transferPendingPlanCriterion(terminalRoot, {
					session: terminal.session,
					criterion: "Visual review",
					fromTask: "T-01",
					toTask: "T-02",
					expectedPreviousHash: terminalPlan.plan_hash,
				}),
			).toThrow(/task is not open: T-02/);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(closedRoot, { recursive: true, force: true });
			rmSync(terminalRoot, { recursive: true, force: true });
		}
	});

	test("replays identical requests and serializes two competing coordinators", async () => {
		const root = createRoot("race");
		const fixture = createSessionFixture(root, {
			criteria: ["Visual review", "Accessibility review"],
		});
		try {
			const initial = readSessionPlan(root, fixture.session);
			const firstRequest: TransferRequest = {
				session: fixture.session,
				criterion: "Visual review",
				fromTask: "T-01",
				toTask: "T-02",
				expectedPreviousHash: initial.plan_hash,
			};
			const first = transferPendingPlanCriterion(root, firstRequest);
			const retry = transferPendingPlanCriterion(root, firstRequest);
			expect(first.status).toBe("amended");
			expect(retry.status).toBe("replayed");
			expect(retry.revision).toBe(1);

			const racedBase = readSessionPlan(root, fixture.session);
			const requests: TransferRequest[] = [
				{
					session: fixture.session,
					criterion: "Accessibility review",
					fromTask: "T-01",
					toTask: "T-02",
					expectedPreviousHash: racedBase.plan_hash,
				},
				{
					session: fixture.session,
					criterion: "Visual review",
					fromTask: "T-02",
					toTask: "T-01",
					expectedPreviousHash: racedBase.plan_hash,
				},
			];
			const outcomes = await Promise.all(
				requests.map((request) => runTransferChild(root, request)),
			);
			expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
			expect(outcomes.filter((outcome) => !outcome.ok)).toEqual([
				expect.objectContaining({ code: "conflict" }),
			]);
			expect(readSessionPlan(root, fixture.session).revision).toBe(2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("managed close metadata does not make amended plan history diverge", async () => {
		const root = createRoot("close");
		try {
			const created = runCliNew(root, "close-after-plan-amend", [
				"implementation",
			]);
			expect(created.status).toBe(0);
			const envelope = JSON.parse(created.stdout) as {
				data: { session: string; taskPath: string; planPath: string };
			};
			const session = envelope.data.session;
			const initial = readSessionPlan(root, session);
			const amend = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					[
						"amend",
						"--session",
						session,
						"--add-criterion",
						"Review remains pending",
						"--to-task",
						"T-01",
						"--expected-previous-hash",
						initial.plan_hash,
					],
					root,
					amend.io,
					defaultOperationContext(),
				),
			).toBe(0);

			startTask(root, { session, taskId: "T-01" });
			transitionTask(root, {
				session,
				taskId: "T-01",
				state: "implemented_untested",
			});
			transitionTask(root, {
				session,
				taskId: "T-01",
				state: "tested_needs_spec_validation",
			});
			const evidence = recordEvidence(root, {
				session,
				taskId: "T-01",
				command: "bun test cli/tests/session-plan.test.ts",
				result: "passed",
				exitCode: 0,
				provenance: "observed",
			});
			const pendingBoard = readFileSync(envelope.data.taskPath, "utf8");
			const pendingEvidence = readFileSync(
				sessionPaths(root, session).evidencePath,
				"utf8",
			);
			expect(() => doneTask(root, { session, taskId: "T-01" })).toThrow(
				/pending criterion/,
			);
			expect(() => closeSession(root, session)).toThrow(/pending criterion/);
			expect(readFileSync(envelope.data.taskPath, "utf8")).toBe(pendingBoard);
			expect(
				readFileSync(sessionPaths(root, session).evidencePath, "utf8"),
			).toBe(pendingEvidence);
			const beforeAcceptance = readSessionPlan(root, session);
			const accepted = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					[
						"amend",
						"--session",
						session,
						"--accept-criterion",
						"Review remains pending",
						"--to-task",
						"T-01",
						"--evidence",
						evidence.id,
						"--expected-previous-hash",
						beforeAcceptance.plan_hash,
					],
					root,
					accepted.io,
					defaultOperationContext(),
				),
			).toBe(0);
			doneTask(root, { session, taskId: "T-01" });
			closeSession(root, session);

			const view = readSessionPlan(root, session);
			expect(view.session_status).toBe("closed");
			expect(view.integrity).toBe("current");
			expect(view.pending_criteria).toEqual([]);
			expect(view.amendments.at(-1)).toMatchObject({
				action: "accept_pending_criterion",
				evidence_id: evidence.id,
			});
			expect(readFileSync(envelope.data.planPath, "utf8")).toContain(
				'status: "closed"',
			);
			expect(readFileSync(envelope.data.taskPath, "utf8")).toContain(
				'status: "closed"',
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

function runKernel(root: string, args: readonly string[]) {
	return spawnSync(process.execPath, [KERNEL_PATH, ...args], {
		cwd: root,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "/usr/bin",
			HOME: tmpdir(),
			TMPDIR: tmpdir(),
		},
	});
}

function cliSession(root: string, tasks: readonly string[]) {
	const created = runCliNew(root, "criteria-regression", tasks);
	expect(created.status).toBe(0);
	return (
		JSON.parse(created.stdout) as {
			data: {
				session: string;
				planPath: string;
				taskPath: string;
				evidencePath: string;
			};
		}
	).data;
}

async function amendPlan(
	root: string,
	session: string,
	flags: readonly string[],
): Promise<{ code: number; output: string }> {
	const io = captureIo();
	const code = await runSessionCommand(
		"plan",
		[
			"amend",
			"--session",
			session,
			...flags,
			"--expected-previous-hash",
			readSessionPlan(root, session).plan_hash,
		],
		root,
		io.io,
		defaultOperationContext(),
	);
	return { code, output: [...io.stdout, ...io.stderr].join("\n") };
}

function boardState(taskPath: string, taskId: string): string {
	const row = readFileSync(taskPath, "utf8")
		.split("\n")
		.find((line) => line.startsWith(`| ${taskId} |`));
	return row?.split("|")[2]?.trim() ?? "";
}

describe("pending criteria regressions", () => {
	test("an observed check on a task with a pending criterion keeps its receipt and names a working acceptance", async () => {
		const root = createRoot("observed-receipt");
		try {
			const session = cliSession(root, ["implementation", "review"]);
			expect(
				(
					await amendPlan(root, session.session, [
						"--add-criterion",
						"Native review",
						"--to-task",
						"T-01",
					])
				).code,
			).toBe(0);
			startTask(root, { session: session.session, taskId: "T-01" });
			const refused = runKernel(root, [
				"done",
				"T-01",
				"-S",
				session.session,
				"-x",
				"ls",
				"--json",
			]);
			expect(refused.status).toBe(2);
			const envelope = JSON.parse(refused.stdout) as {
				error: { code: string; message: string };
				data: { evidence_ids: string[]; next_command: string };
			};
			expect(envelope.error.code).toBe("workbench.pending_criteria");
			const receipt = envelope.data.evidence_ids[0] as string;
			expect(readFileSync(session.evidencePath, "utf8")).toContain(receipt);
			const plan = readSessionPlan(root, session.session);
			expect(envelope.data.next_command).toBe(
				`afol ss plan amend -S ${session.session} --accept-criterion 'Native review' --to-task T-01 --evidence ${receipt} --expected-previous-hash ${plan.plan_hash}`,
			);
			expect(boardState(session.taskPath, "T-01")).toBe(
				"tested_needs_spec_validation",
			);

			const accepted = captureIo();
			expect(
				await runSessionCommand(
					"plan",
					[
						"amend",
						"-S",
						session.session,
						"--accept-criterion",
						"Native review",
						"--to-task",
						"T-01",
						"--evidence",
						receipt,
						"--expected-previous-hash",
						plan.plan_hash,
					],
					root,
					accepted.io,
					defaultOperationContext(),
				),
			).toBe(0);
			const finished = runKernel(root, [
				"done",
				"T-01",
				"-S",
				session.session,
				"--json",
			]);
			expect(finished.status).toBe(0);
			expect(boardState(session.taskPath, "T-01")).toBe("done");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a criterion added while a check runs refuses done but keeps the run's receipt", async () => {
		const root = createRoot("mid-run");
		try {
			const session = cliSession(root, ["implementation"]);
			startTask(root, { session: session.session, taskId: "T-01" });
			const snapshot = taskAttemptSnapshot(root, {
				session: session.session,
				taskId: "T-01",
			});
			expect(
				(
					await amendPlan(root, session.session, [
						"--add-criterion",
						"Owner review",
						"--to-task",
						"T-01",
					])
				).code,
			).toBe(0);
			let refusal: unknown;
			try {
				completeObservedTask(root, {
					session: session.session,
					taskId: "T-01",
					taskAttemptSnapshot: snapshot,
					command: "ls",
					exitCode: 0,
				});
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(PendingCriteriaError);
			const ids = (refusal as PendingCriteriaError).details.evidence_ids;
			expect(ids).toHaveLength(1);
			expect(readFileSync(session.evidencePath, "utf8")).toContain(
				ids[0] as string,
			);
			expect((refusal as Error).message).toContain("--accept-criterion");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("ordinary plan edits and text after the history block do not block show, amend or completion", async () => {
		const root = createRoot("plan-edits");
		try {
			const session = cliSession(root, ["implementation", "review"]);
			expect(
				(
					await amendPlan(root, session.session, [
						"--add-criterion",
						"Native review",
						"--to-task",
						"T-01",
					])
				).code,
			).toBe(0);
			const original = readFileSync(session.planPath, "utf8");
			const history = original.indexOf("<!-- afol:session-plan-history:v1 -->");
			writeFileSync(
				session.planPath,
				`${original.slice(0, history)}- [x] 2026-12-01 12:00Z - progress note\n\n${original.slice(history)}\n## Outcomes\n\nShipped the first pass.\n`,
			);
			const view = readSessionPlan(root, session.session);
			expect(view.integrity).toBe("current");
			expect(view.pending_criteria).toEqual([
				{ task_id: "T-01", criterion: "Native review", status: "pending" },
			]);
			const transfer = await amendPlan(root, session.session, [
				"--criterion",
				"Native review",
				"--from-task",
				"T-01",
				"--to-task",
				"T-02",
			]);
			expect(transfer.code).toBe(0);
			const after = readFileSync(session.planPath, "utf8");
			expect(after).toContain("progress note");
			expect(after.trimEnd().endsWith("Shipped the first pass.")).toBe(true);
			startTask(root, { session: session.session, taskId: "T-01" });
			expect(
				completeObservedTask(root, {
					session: session.session,
					taskId: "T-01",
					command: "ls",
					exitCode: 0,
				}).done,
			).toBeDefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("fenced examples are not criteria and a hidden history names its fence", async () => {
		const root = createRoot("fenced");
		try {
			const session = cliSession(root, ["implementation", "review"]);
			writeFileSync(
				session.planPath,
				`${readFileSync(session.planPath, "utf8")}\n## Notes\n\n\`\`\`md\n## Pending Criteria\n\n- [ ] T-02: example from docs\n\`\`\`\n`,
			);
			expect(readSessionPlan(root, session.session).pending_criteria).toEqual(
				[],
			);
			startTask(root, { session: session.session, taskId: "T-02" });
			expect(
				completeObservedTask(root, {
					session: session.session,
					taskId: "T-02",
					command: "ls",
					exitCode: 0,
				}).done,
			).toBeDefined();
			expect(
				(
					await amendPlan(root, session.session, [
						"--add-criterion",
						"Native review",
						"--to-task",
						"T-01",
					])
				).code,
			).toBe(0);
			const amended = readFileSync(session.planPath, "utf8");
			const history = amended.indexOf("<!-- afol:session-plan-history:v1 -->");
			writeFileSync(
				session.planPath,
				`${amended.slice(0, history)}\`\`\`text\n${amended.slice(history)}`,
			);
			expect(() => readSessionPlan(root, session.session)).toThrow(
				/hidden by the unclosed code fence opened at line \d+; close that fence/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a criterion on a moved or abandoned task can be transferred away, and close names that action", () => {
		const root = createRoot("stranded");
		const fixture = createSessionFixture(root, { criteria: ["Visual review"] });
		try {
			writeFileSync(
				fixture.taskPath,
				readFileSync(fixture.taskPath, "utf8").replace(
					"| T-01 | pending |",
					"| T-01 | moved |",
				),
			);
			const hash = readSessionPlan(root, fixture.session).plan_hash;
			let message = "";
			try {
				closeSession(root, fixture.session);
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toContain(
				`afol ss plan amend -S ${fixture.session} --criterion 'Visual review' --from-task T-01 --to-task T-02 --expected-previous-hash ${hash}`,
			);
			expect(
				transferPendingPlanCriterion(root, {
					session: fixture.session,
					criterion: "Visual review",
					fromTask: "T-01",
					toTask: "T-02",
					expectedPreviousHash: hash,
				}).pending_criteria,
			).toEqual([
				{ task_id: "T-02", criterion: "Visual review", status: "pending" },
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("replays survive close and attempt changes, and accepted artifacts must be unchanged", () => {
		const root = createRoot("replay-artifact");
		const fixture = createSessionFixture(root, {
			criteria: ["Visual review", "Render review"],
		});
		try {
			transitionTask(root, {
				session: fixture.session,
				taskId: "T-01",
				state: "in_progress",
				completionPolicy: "artifact",
			});
			const proof = join(root, "proof.txt");
			writeFileSync(proof, "frame 1");
			const receipt = recordEvidence(root, {
				session: fixture.session,
				taskId: "T-01",
				command: "render",
				result: "passed",
				artifact: "proof.txt",
			});
			const first = {
				session: fixture.session,
				criterion: "Visual review",
				toTask: "T-01",
				evidenceId: receipt.id,
				expectedPreviousHash: readSessionPlan(root, fixture.session).plan_hash,
			};
			expect(acceptPendingPlanCriterion(root, first).status).toBe("amended");
			writeFileSync(proof, "frame 2");
			expect(() =>
				acceptPendingPlanCriterion(root, {
					...first,
					criterion: "Render review",
					expectedPreviousHash: readSessionPlan(root, fixture.session)
						.plan_hash,
				}),
			).toThrow(/artifact changed after receipt/);
			transitionTask(root, {
				session: fixture.session,
				taskId: "T-01",
				state: "problem",
				reason: "retry",
			});
			expect(acceptPendingPlanCriterion(root, first).status).toBe("replayed");
			writeFileSync(
				fixture.taskPath,
				readFileSync(fixture.taskPath, "utf8").replace(
					'status: "in_progress"',
					'status: "closed"\nclosed_at: "2026-12-01T12:00:00.000Z"',
				),
			);
			expect(acceptPendingPlanCriterion(root, first).status).toBe("replayed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("criteria parsing hardening", () => {
	test("criterion text is trimmed consistently and dash-leading criteria are refused at add", () => {
		const root = createRoot("trim");
		const fixture = createSessionFixture(root, {
			criteria: ["Visual review   "],
		});
		try {
			expect(readSessionPlan(root, fixture.session).pending_criteria).toEqual([
				{ task_id: "T-01", criterion: "Visual review", status: "pending" },
			]);
			transitionTask(root, {
				session: fixture.session,
				taskId: "T-01",
				state: "abandoned",
				reason: "owner cancelled",
				trustedInteractive: true,
			});
			const view = readSessionPlan(root, fixture.session);
			expect(view.integrity).toBe("current");
			expect(view.amendments.at(-1)).toMatchObject({
				action: "drop_pending_criterion",
				criterion: "Visual review",
			});
			expect(() =>
				addPendingPlanCriterion(root, {
					session: fixture.session,
					criterion: "-flag-like review",
					toTask: "T-02",
					expectedPreviousHash: view.plan_hash,
				}),
			).toThrow(/cannot start with '-'/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("closed criteria need a history row, fenced history markers and v1-after-v2 rows are refused", () => {
		const root = createRoot("tamper");
		const fixture = createSessionFixture(root, {
			criteria: ["Visual review", "Render review"],
		});
		try {
			const amended = transferPendingPlanCriterion(root, {
				session: fixture.session,
				criterion: "Render review",
				fromTask: "T-01",
				toTask: "T-02",
				expectedPreviousHash: readSessionPlan(root, fixture.session).plan_hash,
			});
			expect(amended.status).toBe("amended");
			const withHistory = readFileSync(fixture.planPath, "utf8");
			writeFileSync(
				fixture.planPath,
				withHistory.replace(
					"- [ ] T-01: Visual review",
					"- [x] T-01: Visual review",
				),
			);
			expect(readSessionPlan(root, fixture.session).integrity).toBe("diverged");
			expect(() => closeSession(root, fixture.session)).toThrow(
				/until its plan is repaired: .*marked complete without a matching AFOL acceptance/,
			);
			writeFileSync(fixture.planPath, withHistory);
			writeFileSync(
				fixture.planPath,
				`${withHistory}\n\`\`\`md\n<!-- afol:session-plan-history:v1 -->\n\`\`\`\n`,
			);
			expect(() => readSessionPlan(root, fixture.session)).toThrow(
				/inside the code fence opened at line \d+/,
			);

			const row = withHistory
				.split("\n")
				.find((line) =>
					line.startsWith("<!-- afol:session-plan-amendment:v1 "),
				);
			const entry = JSON.parse(
				(row as string).slice(
					"<!-- afol:session-plan-amendment:v1 ".length,
					-4,
				),
			) as Record<string, unknown>;
			const { criteria_hash: _c, previous_criteria_hash: _p, ...v1 } = entry;
			const legacyRow = `<!-- afol:session-plan-amendment:v1 ${JSON.stringify({
				...v1,
				revision: 2,
				request_hash: "a".repeat(64),
				previous_body_hash: entry.body_hash,
			})} -->`;
			writeFileSync(
				fixture.planPath,
				withHistory.replace(
					"<!-- /afol:session-plan-history:v1 -->",
					`${legacyRow}\n<!-- /afol:session-plan-history:v1 -->`,
				),
			);
			expect(() => readSessionPlan(root, fixture.session)).toThrow(
				/v1 row after a v2 row/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("legacy plans and scoped plan problems", () => {
	test("a legacy plan with hand-checked criteria and no history lets other work finish and close", () => {
		const root = createRoot("legacy-checked");
		try {
			const session = cliSession(root, ["implementation", "review"]);
			writeFileSync(
				session.planPath,
				`${readFileSync(session.planPath, "utf8")}\n## Pending Criteria\n\n- [x] T-01: Legacy review\n- [-] T-02: Dropped review\n`,
			);
			expect(
				existsSync(join(session.planPath, "..", PLAN_HISTORY_ANCHOR_FILE)),
			).toBe(false);
			const view = readSessionPlan(root, session.session);
			expect(view.integrity).toBe("current");
			expect(view.pending_criteria).toEqual([]);
			startTask(root, { session: session.session, taskId: "T-02" });
			expect(
				completeObservedTask(root, {
					session: session.session,
					taskId: "T-02",
					command: "ls",
					exitCode: 0,
				}).done,
			).toBeDefined();
			transitionTask(root, {
				session: session.session,
				taskId: "T-01",
				state: "abandoned",
				reason: "settled by hand",
			});
			expect(closeSession(root, session.session)).toBeDefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test.each(["add", "transfer", "accept", "drop"] as const)(
		"first amendment preserves legacy settlements (%s)",
		(operation) => {
			const root = createRoot("legacy-amendment");
			try {
				const { session, planPath } = cliSession(root, [
					"implementation",
					"review",
				]);
				writeFileSync(
					planPath,
					readFileSync(planPath, "utf8") +
						"\n## Pending Criteria\n\n- [x] T-01: Legacy review\n- [-] T-02: Legacy drop\n- [ ] T-02: Pending review\n",
				);
				const request = {
					session,
					criterion: "Pending review",
					toTask: "T-02",
					expectedPreviousHash: readSessionPlan(root, session).plan_hash,
				};
				switch (operation) {
					case "add":
						addPendingPlanCriterion(root, {
							...request,
							criterion: "New review",
						});
						break;
					case "transfer":
						transferPendingPlanCriterion(root, {
							...request,
							fromTask: "T-02",
							toTask: "T-01",
						});
						break;
					case "accept": {
						startTask(root, { session, taskId: "T-02" });
						const evidence = recordEvidence(root, {
							session,
							taskId: "T-02",
							command: "ls",
							result: "passed",
							exitCode: 0,
							provenance: "observed",
						});
						acceptPendingPlanCriterion(root, {
							...request,
							evidenceId: evidence.id,
						});
						break;
					}
					case "drop":
						expect(
							dropPendingCriteriaForTask(root, {
								session,
								taskId: "T-02",
								reason: "Owner cancelled",
							})?.dropped,
						).toEqual(["Pending review"]);
						break;
				}
				expect(readSessionPlan(root, session)).toMatchObject({
					integrity: "current",
					revision: 1,
				});
				addPendingPlanCriterion(root, {
					...request,
					criterion: "Follow-up",
					expectedPreviousHash: readSessionPlan(root, session).plan_hash,
				});
				expect(readSessionPlan(root, session)).toMatchObject({
					integrity: "current",
					revision: 2,
				});
				const plan = readFileSync(planPath, "utf8");
				expect(plan).toContain("- [x] T-01: Legacy review");
				expect(plan).toContain("- [-] T-02: Legacy drop");
				writeFileSync(
					planPath,
					plan.replace("- [ ] T-02: Follow-up", "- [x] T-02: Follow-up"),
				);
				expect(readSessionPlan(root, session).integrity).toBe("diverged");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	test("legacy divergence identifies the newly hand-checked criterion", () => {
		const root = createRoot("legacy-divergence-diagnostic");
		try {
			const { session, planPath } = cliSession(root, [
				"implementation",
				"review",
				"packaging",
			]);
			writeFileSync(
				planPath,
				`${readFileSync(planPath, "utf8")}\n## Pending Criteria\n\n- [x] T-01: Legacy review\n- [ ] T-02: Pending review\n`,
			);
			addPendingPlanCriterion(root, {
				session,
				toTask: "T-03",
				criterion: "Another check",
				expectedPreviousHash: readSessionPlan(root, session).plan_hash,
			});
			const plan = readFileSync(planPath, "utf8");
			const edited = plan.replace(
				"- [ ] T-03: Another check",
				"- [x] T-03: Another check",
			);
			const changedLine =
				edited.split("\n").indexOf("- [x] T-03: Another check") + 1;
			const summary = planCriteriaForCompletion(edited);
			expect(summary.integrity).toBe("diverged");
			expect(summary.problem).toContain('criterion "Another check" for T-03');
			expect(summary.problem).toContain(
				`restore "- [ ]" on line ${changedLine}`,
			);
			expect(summary.problem).not.toContain("Legacy review");

			// The digest still validates both the keyed and older hash-only history.
			const keys =
				',"legacy_settled_keys":[["T-01","Legacy review","complete"]]';
			expect(plan).toContain(keys);
			const hashOnly = plan.replace(keys, "");
			expect(planCriteriaForCompletion(hashOnly).integrity).toBe("current");
			const hashOnlyEdited = edited.replace(keys, "");
			expect(planCriteriaForCompletion(hashOnlyEdited)).toMatchObject({
				integrity: "diverged",
				problem: expect.stringContaining("legacy settled criteria"),
			});
			expect(planCriteriaForCompletion(hashOnlyEdited).problem).not.toContain(
				"Legacy review",
			);
			expect(() =>
				planCriteriaForCompletion(
					plan.replace(keys, keys.replace('"complete"', '"dropped"')),
				),
			).toThrow(/amendment history is malformed/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test.each([
		"## Pending Criteria\n\n- [ ] T-01: Must review natively\n",
		"- [ ] T-01: Must review natively\n",
	])("an unclosed fence cannot hide criteria from done (%j)", (hidden) => {
		const root = createRoot("unclosed-fence");
		try {
			const session = cliSession(root, ["implementation", "unrelated"]);
			writeFileSync(
				session.planPath,
				readFileSync(session.planPath, "utf8") +
					"\n## Notes\n\n```text\nexample\n\n" +
					hidden,
			);
			for (const taskId of ["T-01", "T-02"]) {
				startTask(root, { session: session.session, taskId });
			}
			const complete = (taskId: string) =>
				completeObservedTask(root, {
					session: session.session,
					taskId,
					command: "ls",
					exitCode: 0,
				});
			expect(() => complete("T-01")).toThrow(/unclosed code fence/);
			expect(complete("T-02").done).toBeDefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("wrapping the history in a fence stays detected once criteria exist", async () => {
		const root = createRoot("fence-hides-history");
		try {
			const session = cliSession(root, ["implementation", "review"]);
			expect(
				(
					await amendPlan(root, session.session, [
						"--add-criterion",
						"Native review",
						"--to-task",
						"T-01",
					])
				).code,
			).toBe(0);
			const plan = readFileSync(session.planPath, "utf8");
			const history = plan.indexOf("<!-- afol:session-plan-history:v1 -->");
			writeFileSync(
				session.planPath,
				`${plan.slice(0, history).replace("- [ ] T-01: Native review", "- [x] T-01: Native review")}\`\`\`text\n${plan.slice(history)}\`\`\`\n`,
			);
			expect(() => readSessionPlan(root, session.session)).toThrow(
				/inside the code fence opened at line \d+/,
			);
			expect(() => closeSession(root, session.session)).toThrow(
				/until its plan is repaired/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a documentation fence quoting the history marker without criteria does not block done", () => {
		const root = createRoot("doc-marker");
		try {
			const session = cliSession(root, ["implementation"]);
			writeFileSync(
				session.planPath,
				`${readFileSync(session.planPath, "utf8")}\n## Notes\n\n\`\`\`md\n<!-- afol:session-plan-history:v1 -->\n\`\`\`\n`,
			);
			expect(readSessionPlan(root, session.session).integrity).toBe("current");
			startTask(root, { session: session.session, taskId: "T-01" });
			expect(
				completeObservedTask(root, {
					session: session.session,
					taskId: "T-01",
					command: "ls",
					exitCode: 0,
				}).done,
			).toBeDefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("strict verify reports plan divergence only for affected terminal tasks", () => {
		const root = createRoot("verify-scoped-plan");
		try {
			const { session, planPath, taskPath } = cliSession(root, [
				"implementation",
				"review",
			]);
			addPendingPlanCriterion(root, {
				session,
				toTask: "T-01",
				criterion: "Owner review",
				expectedPreviousHash: readSessionPlan(root, session).plan_hash,
			});
			writeFileSync(
				planPath,
				readFileSync(planPath, "utf8").replace("- [ ] T-01:", "- [x] T-01:"),
			);
			writeFileSync(
				taskPath,
				readFileSync(taskPath, "utf8").replaceAll(
					/(\| T-0[12] \|) pending \|/g,
					"$1 abandoned |",
				),
			);
			const result = verifyWorkbenchTasks(
				sessionPaths(root, session).sessionDir,
				true,
			);
			expect(
				result.issues
					.filter((issue) => issue.type === "pending_plan_criterion")
					.map((issue) => issue.taskId),
			).toEqual(["T-01"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a diverged plan refuses done only for the tasks it concerns; close names the repair", async () => {
		const root = createRoot("scoped-integrity");
		try {
			const session = cliSession(root, [
				"implementation",
				"review",
				"packaging",
				"docs",
				"release",
			]);
			expect(
				(
					await amendPlan(root, session.session, [
						"--add-criterion",
						"Owner sign-off",
						"--to-task",
						"T-01",
					])
				).code,
			).toBe(0);
			writeFileSync(
				session.planPath,
				readFileSync(session.planPath, "utf8").replace(
					"- [ ] T-01: Owner sign-off",
					"- [ ] T-03: Owner sign-off",
				),
			);
			expect(readSessionPlan(root, session.session).integrity).toBe("diverged");
			for (const taskId of ["T-01", "T-02", "T-04", "T-05"]) {
				startTask(root, { session: session.session, taskId });
			}
			expect(
				completeObservedTask(root, {
					session: session.session,
					taskId: "T-02",
					command: "ls",
					exitCode: 0,
				}).done,
			).toBeDefined();
			expect(() =>
				completeObservedTask(root, {
					session: session.session,
					taskId: "T-01",
					command: "ls",
					exitCode: 0,
				}),
			).toThrow(PendingCriteriaError);
			expect(
				completeObservedTasks(root, {
					session: session.session,
					taskIds: ["T-04", "T-05"],
					command: "ls",
					exitCode: 0,
				}).done,
			).toHaveLength(2);
			expect(() => closeSession(root, session.session)).toThrow(
				new RegExp(
					`Cannot close session ${session.session} until its plan is repaired: session plan diverged`,
				),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("plan history anchor", () => {
	const HISTORY_OPEN = "<!-- afol:session-plan-history:v1 -->";
	const HISTORY_CLOSE = "<!-- /afol:session-plan-history:v1 -->";

	function anchoredSession(root: string) {
		const session = cliSession(root, ["implementation", "review"]);
		const anchorPath = join(session.planPath, "..", PLAN_HISTORY_ANCHOR_FILE);
		expect(existsSync(anchorPath)).toBe(false);
		addPendingPlanCriterion(root, {
			session: session.session,
			criterion: "Owner sign-off",
			toTask: "T-01",
			expectedPreviousHash: readSessionPlan(root, session.session).plan_hash,
		});
		return { ...session, anchorPath };
	}

	function withoutHistory(plan: string): string {
		const start = plan.indexOf(HISTORY_OPEN);
		const end = plan.indexOf(HISTORY_CLOSE) + HISTORY_CLOSE.length;
		return `${plan.slice(0, start)}${plan.slice(end)}`;
	}

	function refusal(run: () => unknown): PendingCriteriaError {
		try {
			run();
		} catch (error) {
			expect(error).toBeInstanceOf(PendingCriteriaError);
			return error as PendingCriteriaError;
		}
		throw new Error("completion was not refused");
	}

	test("deleting the history and checking a criterion reads as diverged and refuses done", () => {
		const root = createRoot("anchor-tamper");
		try {
			const session = anchoredSession(root);
			expect(
				JSON.parse(readFileSync(session.anchorPath, "utf8")),
			).toMatchObject({ version: 1, revision: 1 });
			writeFileSync(
				session.planPath,
				withoutHistory(readFileSync(session.planPath, "utf8")).replace(
					"- [ ] T-01: Owner sign-off",
					"- [x] T-01: Owner sign-off",
				),
			);
			expect(readSessionPlan(root, session.session).integrity).toBe("diverged");
			for (const taskId of ["T-01", "T-02"]) {
				startTask(root, { session: session.session, taskId });
				const error = refusal(() =>
					completeObservedTask(root, {
						session: session.session,
						taskId,
						command: "ls",
						exitCode: 0,
					}),
				);
				expect(error.details.reason).toBe("plan_integrity");
				expect(error.message).toContain(
					`AFOL recorded revision 1 for this session in ${PLAN_HISTORY_ANCHOR_FILE}`,
				);
				expect(error.details.evidence_ids).toHaveLength(1);
			}
			expect(() => closeSession(root, session.session)).toThrow(
				/until its plan is repaired/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("replayed amendments keep the anchor consistent and later ones advance it", () => {
		const root = createRoot("anchor-replay");
		try {
			const session = cliSession(root, ["implementation", "review"]);
			const request = {
				session: session.session,
				criterion: "Owner sign-off",
				toTask: "T-01",
				expectedPreviousHash: readSessionPlan(root, session.session).plan_hash,
			};
			expect(addPendingPlanCriterion(root, request).status).toBe("amended");
			const anchor = readFileSync(
				join(session.planPath, "..", PLAN_HISTORY_ANCHOR_FILE),
				"utf8",
			);
			expect(addPendingPlanCriterion(root, request).status).toBe("replayed");
			const anchorPath = join(session.planPath, "..", PLAN_HISTORY_ANCHOR_FILE);
			expect(readFileSync(anchorPath, "utf8")).toBe(anchor);
			expect(readSessionPlan(root, session.session).integrity).toBe("current");
			transferPendingPlanCriterion(root, {
				session: session.session,
				criterion: "Owner sign-off",
				fromTask: "T-01",
				toTask: "T-02",
				expectedPreviousHash: readSessionPlan(root, session.session).plan_hash,
			});
			expect(JSON.parse(readFileSync(anchorPath, "utf8"))).toMatchObject({
				revision: 2,
			});
			expect(readSessionPlan(root, session.session).integrity).toBe("current");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("sessions amended before the anchor existed keep working and gain one on the next amendment", () => {
		const root = createRoot("anchor-legacy-history");
		try {
			const session = anchoredSession(root);
			rmSync(session.anchorPath);
			const view = readSessionPlan(root, session.session);
			expect(view.integrity).toBe("current");
			expect(view.revision).toBe(1);
			startTask(root, { session: session.session, taskId: "T-02" });
			expect(
				completeObservedTask(root, {
					session: session.session,
					taskId: "T-02",
					command: "ls",
					exitCode: 0,
				}).done,
			).toBeDefined();
			addPendingPlanCriterion(root, {
				session: session.session,
				criterion: "Packaging check",
				toTask: "T-01",
				expectedPreviousHash: readSessionPlan(root, session.session).plan_hash,
			});
			expect(
				JSON.parse(readFileSync(session.anchorPath, "utf8")),
			).toMatchObject({ revision: 2 });
			expect(readSessionPlan(root, session.session).integrity).toBe("current");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
