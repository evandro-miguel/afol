import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { transformOpenCodeEvents } from "../../tools/afol-eval/adapters/opencode";
import { metricCapViolations } from "../../tools/afol-eval/lib/caps";
import { runProcessTree } from "../../tools/afol-eval/lib/process";
import type { RunSummary, TrialRecord } from "../../tools/afol-eval/lib/types";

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
