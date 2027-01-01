import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { transformOpenCodeEvents } from "../../tools/afol-eval/adapters/opencode";
import { importNativeReceipts } from "../../tools/afol-eval/import-native";
import { metricCapViolations } from "../../tools/afol-eval/lib/caps";
import { runProcessTree } from "../../tools/afol-eval/lib/process";
import type { RunSummary, TrialRecord } from "../../tools/afol-eval/lib/types";
import {
	buildComparison,
	scorecardHtml,
	trialsCsv,
	writeRunArtifacts,
} from "../../tools/afol-eval/report";

const repoRoot = resolve(import.meta.dir, "..", "..");

function runEval(args: string[], cwd = repoRoot) {
	return spawnSync("bun", ["run", "tools/afol-eval/runner.ts", ...args], {
		cwd,
		encoding: "utf8",
		timeout: 60_000,
		maxBuffer: 1024 * 1024,
	});
}

function readRun(runDir: string): {
	summary: RunSummary;
	trials: TrialRecord[];
} {
	return {
		summary: JSON.parse(
			readFileSync(join(runDir, "summary.json"), "utf8"),
		) as RunSummary,
		trials: JSON.parse(
			readFileSync(join(runDir, "trials.json"), "utf8"),
		) as TrialRecord[],
	};
}

describe("afol agent eval runner", () => {
	test("plan is zero-cost and discloses enforceable limits", () => {
		const result = runEval(["--plan", "--profile", "smoke"]);
		expect(result.status).toBe(0);
		const plan = JSON.parse(result.stdout) as Record<string, unknown>;
		expect(plan.zero_model_cost).toBe(true);
		expect(plan.trial_count).toBe(8);
		expect(plan.live_model_comparison).toBe(false);
		expect(plan.enforcement).toMatchObject({
			fixture_hash_preflight: true,
			protected_file_hashes: true,
			whole_process_wall_timeout: true,
			disk_cap: true,
		});
	});

	test("deterministic positive and negative controls produce opposite grading", () => {
		const root = mkdtempSync(join(tmpdir(), "afol-eval-runner-"));
		try {
			const positive = runEval([
				"--profile",
				"tiny",
				"--execute",
				"--adapter",
				"stub",
				"--control",
				"positive",
				"--run-id",
				"positive",
				"--out-dir",
				root,
			]);
			expect(positive.status).toBe(0);
			const positiveRun = readRun(join(root, "positive"));
			expect(positiveRun.summary.passed).toBe(4);
			expect(typeof positiveRun.summary.treatment_order_seed).toBe("string");
			expect(positiveRun.summary.live_model_comparison).toBe(false);
			expect(
				positiveRun.trials.every(
					(trial) =>
						trial.adapter.is_deterministic_stub && !trial.adapter.live_model,
				),
			).toBe(true);
			expect(
				positiveRun.trials.every((trial) =>
					trial.notes.includes("execution-workspace-isolated-outside-git:true"),
				),
			).toBe(true);

			const negative = runEval([
				"--profile",
				"tiny",
				"--execute",
				"--adapter",
				"stub",
				"--control",
				"negative",
				"--run-id",
				"negative",
				"--out-dir",
				root,
			]);
			expect(negative.status).toBe(1);
			const negativeRun = readRun(join(root, "negative"));
			expect(negativeRun.summary.passed).toBe(0);
			expect(negativeRun.summary.failed).toBe(4);
			expect(
				negativeRun.trials.every((trial) => trial.failure_class === "control"),
			).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 120_000);

	test("metric caps distinguish token and tool-call excess", () => {
		expect(
			metricCapViolations(
				{ tokens: { total: 20001 }, tools: { total_calls: 513 } },
				{ maxTotalTokens: 20000, maxToolCalls: 512 },
			),
		).toEqual([
			"token-cap-exceeded:20001>20000",
			"tool-call-cap-exceeded:513>512",
		]);
		expect(
			metricCapViolations(
				{ tokens: { total: null }, tools: { total_calls: 1 } },
				{ maxTotalTokens: 20000, maxToolCalls: 512 },
			),
		).toEqual([]);
	});

	test("opencode adapter normalizes observed step usage and tool items", () => {
		const transformed = transformOpenCodeEvents([
			JSON.stringify({
				type: "step_start",
				timestamp: 1798755381837,
				part: { id: "step-a", type: "step-start" },
			}),
			JSON.stringify({
				type: "tool",
				timestamp: 1798755381900,
				part: {
					id: "tool-a",
					type: "tool",
					tool: "bash",
					state: {
						status: "completed",
						input: { command: "bun test" },
						metadata: { exit_code: 0 },
						time: { start: 1798755381850, end: 1798755381900 },
					},
				},
			}),
			JSON.stringify({
				type: "step_finish",
				timestamp: 1798755382172,
				part: {
					id: "finish-a",
					type: "step-finish",
					cost: 0,
					tokens: {
						total: 14771,
						input: 14711,
						output: 3,
						reasoning: 57,
						cache: { write: 0, read: 0 },
					},
				},
			}),
		]);
		expect(transformed.costUsd).toBe(0);
		expect(
			transformed.events.some((line) => line.includes('"input_tokens":14711')),
		).toBe(true);
		expect(
			transformed.events.some((line) => line.includes('"command_execution"')),
		).toBe(true);
	});

	test("opencode adapter preserves unknown telemetry when event boundaries are absent", () => {
		const transformed = transformOpenCodeEvents([]);
		expect(transformed.events).toEqual([]);
		expect(transformed.costUsd).toBeNull();
		expect(
			transformed.notes.includes(
				"opencode-normalized-events-incomplete:boundaries-missing",
			),
		).toBe(true);
	});
});

function comparisonTrial(input: {
	arm: "vanilla" | "afol";
	repetition: number;
	status: TrialRecord["status"];
	behavioralPass: boolean;
	trialId: string;
	executionMs: number;
	totalMs: number;
	normalizedMs: number | null;
	tokens: number | null;
	tools: number | null;
	effort?: string;
}): TrialRecord {
	return {
		schema_version: "afol_eval_trial_v1",
		run_id: "comparison-fixture",
		trial_id: input.trialId,
		case_id: "C1",
		case_version: "1",
		category: "regression",
		arm: input.arm,
		repetition: input.repetition,
		control: "none",
		adapter: {
			kind: "stub",
			model: "test-model",
			effort: input.effort ?? "low",
			is_deterministic_stub: true,
			live_model: false,
		},
		prompt_sha256: "prompt",
		fixture_sha256: "fixture",
		afol_runtime_sha256: input.arm === "afol" ? "runtime" : null,
		treatment_sha256: `${input.arm}-treatment`,
		control_sha256: null,
		status: input.status,
		failure_class: input.status === "passed" ? "none" : "agent",
		timing: {
			setup_ms: 1,
			execution_wall_ms: input.executionMs,
			grading_wall_ms: 2,
			total_wall_ms: input.totalMs,
		},
		resources: {
			cpu_seconds: 1,
			max_rss_bytes: 1,
			disk_bytes_before: 0,
			disk_bytes_after: 0,
			disk_bytes_delta: 0,
			output_bytes: 0,
			reported_cost_usd: 0,
		},
		metrics:
			input.normalizedMs === null
				? null
				: {
						tokens: { total: input.tokens },
						timing: { wall_clock_ms: input.normalizedMs },
						tools: { total_calls: input.tools },
					},
		grading: {
			schema_version: "afol_eval_grade_v1",
			grader_version: "test",
			status: input.behavioralPass ? "passed" : "failed",
			pass: input.behavioralPass,
			checks: [],
			protected_violations: [],
			artifacts: [],
			notes: [],
		},
		protected_violations: [],
		notes: [],
		raw_evidence: {
			events_path: null,
			events_sha256: null,
			adapter_stdout_sha256: null,
			adapter_stderr_sha256: null,
		},
	};
}

function comparisonRows(): TrialRecord[] {
	return [
		comparisonTrial({
			arm: "afol",
			repetition: 1,
			status: "passed",
			behavioralPass: true,
			trialId: "r1-afol",
			executionMs: 240,
			totalMs: 310,
			normalizedMs: null,
			tokens: null,
			tools: null,
		}),
		comparisonTrial({
			arm: "vanilla",
			repetition: 1,
			status: "passed",
			behavioralPass: true,
			trialId: "r1-vanilla",
			executionMs: 200,
			totalMs: 260,
			normalizedMs: 180,
			tokens: 200,
			tools: 3,
		}),
		comparisonTrial({
			arm: "afol",
			repetition: 2,
			status: "failed",
			behavioralPass: false,
			trialId: "r2-afol",
			executionMs: 110,
			totalMs: 165,
			normalizedMs: 90,
			tokens: 110,
			tools: 2,
			effort: "high",
		}),
		comparisonTrial({
			arm: "vanilla",
			repetition: 2,
			status: "timeout",
			behavioralPass: true,
			trialId: "r2-vanilla",
			executionMs: 100,
			totalMs: 150,
			normalizedMs: 80,
			tokens: 100,
			tools: 1,
		}),
		comparisonTrial({
			arm: "vanilla",
			repetition: 3,
			status: "passed",
			behavioralPass: true,
			trialId: "r3-vanilla-a",
			executionMs: 300,
			totalMs: 350,
			normalizedMs: 290,
			tokens: 300,
			tools: 4,
		}),
		comparisonTrial({
			arm: "vanilla",
			repetition: 3,
			status: "failed",
			behavioralPass: false,
			trialId: "r3-vanilla-b",
			executionMs: 301,
			totalMs: 351,
			normalizedMs: 291,
			tokens: 301,
			tools: 5,
		}),
	];
}

function minimalSummary(): RunSummary {
	return {
		schema_version: "afol_eval_run_v1",
		run_id: "comparison-fixture",
		created_at: "2026-01-01T00:00:00.000Z",
		manifest_id: "test",
		harness_revision: null,
		harness_dirty: null,
		opencode_version: null,
		profile: "test",
		adapter: "stub",
		control: "none",
		treatment_order_seed: null,
		live_model_comparison: false,
		live_model_reason: "test fixture",
		total_trials: 0,
		passed: 0,
		failed: 0,
		infrastructure_errors: 0,
		cap_exceeded: 0,
		timeouts: 0,
		per_arm: {
			vanilla: {
				trials: 0,
				passed: 0,
				pass_rate: null,
				tokens_total: null,
				wall_ms_total: 0,
			},
			afol: {
				trials: 0,
				passed: 0,
				pass_rate: null,
				tokens_total: null,
				wall_ms_total: 0,
			},
		},
		notes: [],
	};
}

describe("afol agent eval comparison reporting", () => {
	test("matches repetitions deterministically and separates strict, behavioral, and timing outcomes", () => {
		const rows = comparisonRows();
		const comparison = buildComparison(rows);
		expect(comparison.trials).toBe(6);
		expect(comparison.pair_groups).toBe(3);
		expect(comparison.matched_pairs).toBe(1);
		expect(comparison.invalid_pair_groups).toBe(2);
		expect(comparison.duplicate_pair_groups).toBe(1);
		expect(comparison.missing_counterpart_pairs).toBe(1);
		expect(comparison.provenance_mismatch_pairs).toBe(1);

		const first = comparison.pairs.find(
			(pair) => pair.case_id === "C1" && pair.repetition === 1,
		);
		expect(first?.validity).toBe("matched");
		expect(first?.strict.vanilla_pass).toBe(true);
		expect(first?.strict.afol_pass).toBe(true);
		expect(first?.behavioral.vanilla_pass).toBe(true);
		expect(first?.behavioral.afol_pass).toBe(true);
		expect(first?.strict.pass_delta_pp).toBe(0);
		expect(first?.behavioral.pass_delta_pp).toBe(0);
		expect(first?.timing_delta_ms.execution_wall).toBe(40);
		expect(first?.timing_delta_ms.total_wall).toBe(50);
		expect(first?.timing_delta_ms.normalized_event).toBeNull();
		expect(first?.metric_deltas.tokens_total).toBeNull();
		expect(first?.censoring.censored).toBe(false);

		const mismatched = comparison.pairs.find((pair) => pair.repetition === 2);
		expect(mismatched?.validity).toBe("provenance_mismatch");
		expect(mismatched?.provenance_mismatches).toEqual(["adapter.effort"]);
		expect(mismatched?.strict.vanilla_pass).toBe(false);
		expect(mismatched?.behavioral.vanilla_pass).toBe(true);
		expect(mismatched?.behavioral.afol_pass).toBe(false);
		expect(mismatched?.timing_delta_ms.execution_wall).toBeNull();
		expect(mismatched?.censoring.censored).toBe(true);

		const duplicate = comparison.pairs.find((pair) => pair.repetition === 3);
		expect(duplicate?.validity).toBe("duplicate_trials");
		expect(duplicate?.duplicate_arms).toEqual(["vanilla"]);
		expect(duplicate?.missing_arms).toEqual(["afol"]);
		expect(duplicate?.trial_ids.vanilla).toEqual([
			"r3-vanilla-a",
			"r3-vanilla-b",
		]);

		const aggregate = comparison.cases.find((row) => row.case_id === "C1");
		expect(aggregate?.matched_pairs).toBe(1);
		expect(aggregate?.invalid_pair_groups).toBe(2);
		expect(aggregate?.strict.denominator_pairs).toBe(1);
		expect(aggregate?.strict.both_passed_pairs).toBe(1);
		expect(aggregate?.strict.censored_pairs).toBe(0);
		expect(aggregate?.behavioral.vanilla_passes).toBe(1);
		expect(aggregate?.behavioral.afol_passes).toBe(1);
		expect(
			aggregate?.success_conditioned_metrics.execution_wall_delta_ms,
		).toMatchObject({ observations: 1, missing: 0, mean: 40, deltas: [40] });
		expect(
			aggregate?.success_conditioned_metrics.normalized_event_wall_delta_ms,
		).toMatchObject({ observations: 0, missing: 1, mean: null, deltas: [] });
		expect(
			aggregate?.success_conditioned_metrics.tokens_total_delta.mean,
		).toBeNull();

		const withoutFirstRepeat = buildComparison(
			rows.filter((row) => row.repetition !== 1),
		);
		const reducedAggregate = withoutFirstRepeat.cases.find(
			(row) => row.case_id === "C1",
		);
		expect(reducedAggregate?.matched_pairs).toBe(0);
		expect(reducedAggregate?.strict.both_passed_pairs).toBe(0);

		expect(JSON.stringify(buildComparison([...rows].reverse()))).toBe(
			JSON.stringify(comparison),
		);
	});

	test("CSV, JSON, and HTML expose consistent strict and behavioral outcomes", () => {
		const rows = comparisonRows();
		const comparison = buildComparison(rows);
		const timedOut = comparison.pairs.find((pair) => pair.repetition === 2);
		const csv = trialsCsv(rows);
		const html = scorecardHtml(minimalSummary(), rows);
		expect(timedOut?.strict.vanilla_pass).toBe(false);
		expect(timedOut?.behavioral.vanilla_pass).toBe(true);
		expect(csv).toContain("strict_pass,behavioral_pass");
		expect(csv).toContain("timeout,false,true");
		expect(csv).toContain("normalized_event_wall_ms");
		expect(html).toContain("Strict pass");
		expect(html).toContain("Behavioral pass");
		expect(html).toContain("<td>timeout</td><td>false</td><td>true</td>");
		expect(html).toContain("duplicate_trials");
		expect(html).toContain("Mean Δ normalized-event ms");
	});

	test("artifact writes await CSV/HTML failures and propagate them", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-eval-write-"));
		try {
			mkdirSync(join(root, "trials.csv"));
			let error: unknown = null;
			try {
				await writeRunArtifacts(root, minimalSummary(), []);
			} catch (caught) {
				error = caught;
			}
			expect(error).not.toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

function nativeGrade(pass: boolean) {
	return {
		schema_version: "afol_eval_grade_v1" as const,
		grader_version: "native-test",
		status: pass ? ("passed" as const) : ("failed" as const),
		pass,
		checks: [],
		protected_violations: [],
		artifacts: [],
		notes: [],
	};
}

function nativeReceipt(arm: "vanilla" | "afol", tokens: number | null) {
	return {
		schema_version: "afol_eval_native_receipt_v1" as const,
		run_id: "native-fixture",
		case_id: "AFOL-04",
		arm,
		repetition: 1,
		control: "none" as const,
		live_model: true,
		afol_runtime_sha256: arm === "afol" ? "runtime-fixture" : null,
		budget: {
			time_seconds: 150,
			max_tokens: 150_000,
			max_output_bytes: 1_048_576,
			max_disk_bytes: 16_777_216,
			max_tool_calls: 512,
		},
		native: {
			session_id: `devin-${arm}-fixture`,
			session_url: `https://app.devin.ai/sessions/${arm}-fixture`,
			mode: "free",
			harness: "devin-cloud-native-test",
			model: "SWE-2",
			effort: "free",
			prompt_facts_sha256: "same-prompt-facts",
			started_at: "2027-01-01T00:00:00.000Z",
			finished_at: "2027-01-01T00:01:00.000Z",
			free_mode_verified: true,
			free_slot_available_before_start: true,
			no_paid_fallback_verified: true,
			spend_observed: true,
			actual_spend_usd: 0 as number | null,
			acus_consumed: 0,
			tokens_total: tokens,
			tool_calls: arm === "afol" ? 3 : 2,
			token_source: tokens === null ? null : "test receipt",
			tool_count_source: "test receipt",
		},
		execution: {
			timed_out: false,
			setup_ms: 10,
			execution_wall_ms: null,
			grading_wall_ms: 20,
			total_wall_ms: 60_000,
		},
		resources: {
			cpu_seconds: null,
			max_rss_bytes: null,
			disk_bytes_before: 100,
			disk_bytes_after: arm === "afol" ? 160 : 150,
			output_bytes: 42,
		},
		grading: nativeGrade(true),
		raw_evidence: {
			events_path: null,
			events_sha256: null,
			adapter_stdout_sha256: null,
			adapter_stderr_sha256: null,
		},
		notes: ["deterministic importer fixture; not a real session"],
	};
}

describe("afol native receipt importer", () => {
	test("imports paired native receipts into comparison v2 with explicit zero spend", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-native-import-"));
		try {
			const result = await importNativeReceipts({
				profileId: "tiny",
				runId: "native-fixture",
				outDir: root,
				receipts: [nativeReceipt("vanilla", 100), nativeReceipt("afol", 150)],
				harnessRevision: "test-revision",
				harnessDirty: false,
			});
			expect(result.summary.adapter).toBe("devin-native");
			expect(result.summary.passed).toBe(2);
			expect(result.summary.live_model_comparison).toBe(true);
			const comparison = JSON.parse(
				readFileSync(join(result.runDir, "comparison.json"), "utf8"),
			) as ReturnType<typeof buildComparison>;
			expect(comparison.schema_version).toBe("afol_eval_comparison_v2");
			expect(comparison.matched_pairs).toBe(1);
			expect(comparison.invalid_pair_groups).toBe(0);
			const pair = comparison.pairs[0];
			expect(pair?.strict.both_passed).toBe(true);
			expect(pair?.metric_deltas.tokens_total).toBe(50);
			expect(pair?.metric_deltas.reported_cost_usd).toBe(0);
			expect(pair?.metric_deltas.tool_calls).toBe(1);
			expect(pair?.timing_delta_ms.execution_wall).toBeNull();
			expect(pair?.timing_delta_ms.total_wall).toBe(0);
			expect(readFileSync(join(result.runDir, "trials.csv"), "utf8")).toContain(
				"devin-native",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("unverified zero spend invalidates strict success without inventing telemetry", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-native-import-"));
		try {
			const afol = nativeReceipt("afol", null);
			afol.native.spend_observed = false;
			afol.native.actual_spend_usd = null;
			const result = await importNativeReceipts({
				profileId: "tiny",
				runId: "native-fixture",
				outDir: root,
				receipts: [nativeReceipt("vanilla", 100), afol],
				harnessRevision: "test-revision",
				harnessDirty: false,
			});
			const importedAfol = result.trials.find((trial) => trial.arm === "afol");
			expect(importedAfol?.status).toBe("infrastructure_error");
			expect(importedAfol?.grading?.pass).toBe(true);
			expect(importedAfol?.notes).toContain(
				"native-zero-spend-not-confirmed:invalid-for-free-comparison",
			);
			expect(importedAfol?.notes).toContain(
				"native-token-telemetry-unobserved:null",
			);
			const comparison = JSON.parse(
				readFileSync(join(result.runDir, "comparison.json"), "utf8"),
			) as ReturnType<typeof buildComparison>;
			expect(comparison.pairs[0]?.strict.afol_pass).toBe(false);
			expect(comparison.pairs[0]?.behavioral.afol_pass).toBe(true);
			expect(comparison.pairs[0]?.metric_deltas.tokens_total).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("observed declared-budget excess becomes cap exceeded", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-native-import-"));
		try {
			const afol = nativeReceipt("afol", 150);
			afol.native.tool_calls = 513;
			const result = await importNativeReceipts({
				profileId: "tiny",
				runId: "native-fixture",
				outDir: root,
				receipts: [nativeReceipt("vanilla", 100), afol],
				harnessRevision: "test-revision",
				harnessDirty: false,
			});
			const importedAfol = result.trials.find((trial) => trial.arm === "afol");
			expect(importedAfol?.status).toBe("cap_exceeded");
			expect(importedAfol?.grading?.pass).toBe(true);
			expect(importedAfol?.notes).toContain(
				"native-declared-budget-exceeded:tool-calls",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("observed nonzero spend is cap exceeded even when free fallback is unattested", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-native-import-"));
		try {
			const afol = nativeReceipt("afol", 150);
			afol.native.actual_spend_usd = 0.01;
			afol.native.no_paid_fallback_verified = false;
			const result = await importNativeReceipts({
				profileId: "tiny",
				runId: "native-fixture",
				outDir: root,
				receipts: [nativeReceipt("vanilla", 100), afol],
				harnessRevision: "test-revision",
				harnessDirty: false,
			});
			expect(result.trials.find((trial) => trial.arm === "afol")?.status).toBe(
				"cap_exceeded",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rejects declared budgets above locked manifest caps", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-native-import-"));
		try {
			const afol = nativeReceipt("afol", 150);
			afol.budget = { ...afol.budget, max_tool_calls: 513 };
			await expect(
				importNativeReceipts({
					profileId: "tiny",
					runId: "native-fixture",
					outDir: root,
					receipts: [nativeReceipt("vanilla", 100), afol],
				}),
			).rejects.toThrow(/must share prompt facts hash and budget/);

			const vanilla = nativeReceipt("vanilla", 100);
			vanilla.run_id = "native-fixture-2";
			afol.run_id = "native-fixture-2";
			vanilla.budget = { ...vanilla.budget, max_tool_calls: 513 };
			await expect(
				importNativeReceipts({
					profileId: "tiny",
					runId: "native-fixture-2",
					outDir: root,
					receipts: [vanilla, afol],
				}),
			).rejects.toThrow(/tool-call budget exceeds the locked case cap/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("does not infer execution cap from total wall and rejects inconsistent grades", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-native-import-"));
		try {
			const afol = nativeReceipt("afol", 150);
			afol.execution.total_wall_ms = 151_000;
			const result = await importNativeReceipts({
				profileId: "tiny",
				runId: "native-fixture",
				outDir: root,
				receipts: [nativeReceipt("vanilla", 100), afol],
			});
			const importedAfol = result.trials.find((trial) => trial.arm === "afol");
			expect(importedAfol?.status).toBe("passed");
			expect(importedAfol?.notes).toContain(
				"native-time-cap-unassessable:execution-wall-null",
			);

			const inconsistent = nativeReceipt("afol", 150);
			inconsistent.run_id = "native-fixture-inconsistent";
			inconsistent.grading = { ...inconsistent.grading, status: "failed" };
			const vanilla = nativeReceipt("vanilla", 100);
			vanilla.run_id = "native-fixture-inconsistent";
			const invalid = await importNativeReceipts({
				profileId: "tiny",
				runId: "native-fixture-inconsistent",
				outDir: root,
				receipts: [vanilla, inconsistent],
			});
			expect(invalid.trials.find((trial) => trial.arm === "afol")?.status).toBe(
				"infrastructure_error",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("rejects mixed model or prompt facts before writing a comparison", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-native-import-"));
		try {
			const afol = nativeReceipt("afol", 150);
			afol.native.model = "different-model";
			await expect(
				importNativeReceipts({
					profileId: "tiny",
					runId: "native-fixture",
					outDir: root,
					receipts: [nativeReceipt("vanilla", 100), afol],
				}),
			).rejects.toThrow(
				/share harness, mode, model, effort, and live-model kind/,
			);

			const promptAfol = nativeReceipt("afol", 150);
			promptAfol.run_id = "native-fixture-prompt";
			promptAfol.native.prompt_facts_sha256 = "different-prompt-facts";
			const promptVanilla = nativeReceipt("vanilla", 100);
			promptVanilla.run_id = "native-fixture-prompt";
			await expect(
				importNativeReceipts({
					profileId: "tiny",
					runId: "native-fixture-prompt",
					outDir: root,
					receipts: [promptVanilla, promptAfol],
				}),
			).rejects.toThrow(/must share prompt facts hash and budget/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("afol agent eval process guard", () => {
	test("whole-process timeout terminates a sleeper", async () => {
		const result = await runProcessTree(["sh", "-c", "sleep 5"], {
			cwd: repoRoot,
			timeoutMs: 250,
			maxOutputBytes: 4096,
		});
		expect(result.timed_out).toBe(true);
		expect(result.wall_clock_ms).toBeLessThan(2500);
	});

	test("output cap terminates runaway output", async () => {
		const result = await runProcessTree(["sh", "-c", "yes x"], {
			cwd: repoRoot,
			timeoutMs: 5000,
			maxOutputBytes: 1024,
		});
		expect(result.output_capped).toBe(true);
	});

	test("disk cap terminates runaway file growth", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-eval-disk-"));
		try {
			const result = await runProcessTree(
				["sh", "-c", "while :; do echo 0123456789 >> big; done"],
				{
					cwd: root,
					timeoutMs: 5000,
					maxOutputBytes: 4096,
					diskLimit: { path: root, maxBytes: 16 * 1024 },
				},
			);
			expect(result.disk_capped).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("exited leaders cannot leave process-group orphans alive", async () => {
		const root = mkdtempSync(join(tmpdir(), "afol-eval-orphan-"));
		try {
			const result = await runProcessTree(["sh", "-c", "sleep 37 & exit 0"], {
				cwd: root,
				timeoutMs: 5000,
				maxOutputBytes: 4096,
			});
			expect(result.exit_code).toBe(0);
			expect(result.orphan_processes_detected).toBe(true);
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
			const ps = spawnSync("ps", ["-eo", "comm,args"], { encoding: "utf8" });
			const survivors = ps.stdout
				.split("\n")
				.some((line) => line.trim() === "sleep sleep 37");
			expect(survivors).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
