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
	doneTask,
	recordEvidence,
	sessionPaths,
	startTask,
	transitionTask,
} from "../services/workbench/lifecycle";
import {
	acceptPendingPlanCriterion,
	addPendingPlanCriterion,
	planCriteriaForCompletion,
	readSessionPlan,
	transferPendingPlanCriterion,
} from "../services/workbench/session-plan";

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
		for (const [name, preparePlan, criterion] of [
			[
				"history-marker",
				(plan: string) => plan,
				"<!-- /afol:session-plan-history:v1 -->",
			],
			[
				"byte-limit",
				(plan: string) =>
					`${plan}${"x".repeat(999_500 - Buffer.byteLength(plan))}`,
				"Review",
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
				).toThrow();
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
			expect(readFileSync(newEnvelope.data.taskPath, "utf8")).toBe(taskBefore);
			expect(readFileSync(newEnvelope.data.evidencePath, "utf8")).toBe(
				evidenceBefore,
			);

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
			expect(planCriteriaForCompletion(readFileSync(planPath, "utf8"))).toEqual(
				{
					integrity: "current",
					pending_criteria: [],
				},
			);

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

	test("detects divergence after an amendment and rejects closed or terminal destinations", () => {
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
				raw.replace("# Plan: review", "# Plan: directly changed"),
				"utf8",
			);
			expect(readSessionPlan(root, amended.session).integrity).toBe("diverged");
			const replay = { ...request, expectedPreviousHash: initial.plan_hash };
			expect(() => transferPendingPlanCriterion(root, replay)).toThrow(
				/session plan diverged/,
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
