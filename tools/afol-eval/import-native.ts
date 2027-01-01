import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
	findCase,
	findProfile,
	loadManifest,
	manifestMismatch,
} from "./lib/manifest";
import type {
	ControlKind,
	EvalProfile,
	GradeResult,
	RunSummary,
	TreatmentArm,
	TrialRecord,
} from "./lib/types";
import { writeRunArtifacts } from "./report";

type NativeReceipt = {
	schema_version: "afol_eval_native_receipt_v1";
	run_id: string;
	case_id: string;
	arm: TreatmentArm;
	repetition: number;
	control: ControlKind;
	live_model: boolean;
	afol_runtime_sha256: string | null;
	budget: {
		time_seconds: number;
		max_tokens: number | null;
		max_output_bytes: number;
		max_disk_bytes: number;
		max_tool_calls: number;
	};
	native: {
		session_id: string;
		session_url: string | null;
		mode: string;
		harness: string;
		model: string;
		effort: string | null;
		prompt_facts_sha256: string;
		started_at: string;
		finished_at: string;
		free_mode_verified: boolean;
		free_slot_available_before_start: boolean;
		no_paid_fallback_verified: boolean;
		spend_observed: boolean;
		actual_spend_usd: number | null;
		acus_consumed: number | null;
		tokens_total: number | null;
		tool_calls: number | null;
		token_source: string | null;
		tool_count_source: string | null;
	};
	execution: {
		timed_out: boolean;
		setup_ms: number;
		execution_wall_ms: number | null;
		grading_wall_ms: number | null;
		total_wall_ms: number;
	};
	resources: {
		cpu_seconds: number | null;
		max_rss_bytes: number | null;
		disk_bytes_before: number;
		disk_bytes_after: number;
		output_bytes: number;
	};
	grading: GradeResult | null;
	raw_evidence?: {
		events_path?: string | null;
		events_sha256?: string | null;
		adapter_stdout_sha256?: string | null;
		adapter_stderr_sha256?: string | null;
	};
	notes?: string[];
};

type Options = {
	profile: string;
	caseId: string | null;
	runId: string;
	outDir: string;
	receiptPaths: string[];
};

function isNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function requireNumber(value: unknown, name: string): number {
	if (!isNumber(value)) throw new Error(`receipt ${name} must be a number`);
	return value;
}

function nullableNumber(value: unknown, name: string): number | null {
	if (value === null) return null;
	return requireNumber(value, name);
}

function requireString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.length === 0)
		throw new Error(`receipt ${name} must be a non-empty string`);
	return value;
}

function readReceipt(path: string): NativeReceipt {
	const receipt = JSON.parse(readFileSync(path, "utf8")) as NativeReceipt;
	if (receipt.schema_version !== "afol_eval_native_receipt_v1")
		throw new Error(`${path}: unsupported native receipt schema`);
	return receipt;
}

function validGrade(grading: GradeResult | null): grading is GradeResult {
	return (
		grading !== null &&
		grading.schema_version === "afol_eval_grade_v1" &&
		typeof grading.pass === "boolean" &&
		(grading.status === "passed" ||
			grading.status === "failed" ||
			grading.status === "infrastructure_error") &&
		(grading.status !== "passed" || grading.pass === true) &&
		(grading.status !== "failed" || grading.pass === false) &&
		Array.isArray(grading.checks) &&
		Array.isArray(grading.protected_violations) &&
		Array.isArray(grading.artifacts) &&
		Array.isArray(grading.notes)
	);
}

function summarizeNative(
	runId: string,
	profile: EvalProfile,
	control: ControlKind,
	manifestId: string,
	trials: TrialRecord[],
	notes: string[],
	provenance: {
		harness_revision: string | null;
		harness_dirty: boolean | null;
	},
): RunSummary {
	const perArm = Object.fromEntries(
		profile.arms.map((arm) => {
			const rows = trials.filter((trial) => trial.arm === arm);
			const tokenValues = rows.map((trial) => {
				const metrics = trial.metrics as {
					tokens?: { total?: number | null };
				} | null;
				return metrics?.tokens?.total ?? null;
			});
			return [
				arm,
				{
					trials: rows.length,
					passed: rows.filter((trial) => trial.status === "passed").length,
					pass_rate:
						rows.length === 0
							? null
							: rows.filter((trial) => trial.status === "passed").length /
								rows.length,
					tokens_total: tokenValues.every((value) => value !== null)
						? tokenValues.reduce<number>((sum, value) => sum + (value ?? 0), 0)
						: null,
					wall_ms_total: rows.reduce(
						(sum, trial) => sum + trial.timing.total_wall_ms,
						0,
					),
				},
			];
		}),
	) as RunSummary["per_arm"];
	return {
		schema_version: "afol_eval_run_v1",
		run_id: runId,
		created_at: new Date().toISOString(),
		manifest_id: manifestId,
		harness_revision: provenance.harness_revision,
		harness_dirty: provenance.harness_dirty,
		opencode_version: null,
		profile: profile.id,
		adapter: "devin-native",
		control,
		treatment_order_seed: null,
		live_model_comparison: trials.some((trial) => trial.adapter.live_model),
		live_model_reason:
			"imported native Devin receipts; free-mode, spend, token, and tool fields are explicit operator-recorded observations, with null preserved when unobserved",
		total_trials: trials.length,
		passed: trials.filter((trial) => trial.status === "passed").length,
		failed: trials.filter((trial) => trial.status === "failed").length,
		infrastructure_errors: trials.filter(
			(trial) => trial.status === "infrastructure_error",
		).length,
		cap_exceeded: trials.filter((trial) => trial.status === "cap_exceeded")
			.length,
		timeouts: trials.filter((trial) => trial.status === "timeout").length,
		per_arm: perArm,
		notes,
	};
}

function trialFromReceipt(
	receipt: NativeReceipt,
	caseDef: ReturnType<typeof findCase>,
	effectiveTimeoutSeconds: number,
): TrialRecord {
	if (typeof receipt.live_model !== "boolean")
		throw new Error("receipt live_model must be boolean");
	if (
		receipt.control !== "positive" &&
		receipt.control !== "negative" &&
		receipt.control !== "none"
	)
		throw new Error("receipt control must be positive, negative, or none");
	if (typeof receipt.execution?.timed_out !== "boolean")
		throw new Error("receipt execution.timed_out must be boolean");
	requireString(receipt.native?.session_id, "native.session_id");
	requireString(receipt.native.mode, "native.mode");
	requireString(receipt.native.harness, "native.harness");
	requireString(receipt.native.model, "native.model");
	requireString(
		receipt.native.prompt_facts_sha256,
		"native.prompt_facts_sha256",
	);
	requireNumber(receipt.budget?.time_seconds, "budget.time_seconds");
	nullableNumber(receipt.budget?.max_tokens, "budget.max_tokens");
	requireNumber(receipt.budget?.max_output_bytes, "budget.max_output_bytes");
	requireNumber(receipt.budget?.max_disk_bytes, "budget.max_disk_bytes");
	requireNumber(receipt.budget?.max_tool_calls, "budget.max_tool_calls");
	if (receipt.budget.time_seconds > effectiveTimeoutSeconds)
		throw new Error("receipt time budget exceeds the locked case/profile cap");
	if (
		receipt.budget.max_tokens !== null &&
		receipt.budget.max_tokens > caseDef.max_total_tokens
	)
		throw new Error("receipt token budget exceeds the locked case cap");
	if (receipt.budget.max_output_bytes > caseDef.max_output_kb * 1024)
		throw new Error("receipt output budget exceeds the locked case cap");
	if (receipt.budget.max_disk_bytes > caseDef.max_disk_mb * 1024 * 1024)
		throw new Error("receipt disk budget exceeds the locked case cap");
	if (receipt.budget.max_tool_calls > caseDef.max_tool_calls)
		throw new Error("receipt tool-call budget exceeds the locked case cap");
	if (receipt.arm === "afol")
		requireString(receipt.afol_runtime_sha256, "afol_runtime_sha256");
	else if (receipt.afol_runtime_sha256 !== null)
		throw new Error("vanilla receipts must have null afol_runtime_sha256");
	requireString(receipt.native.started_at, "native.started_at");
	requireString(receipt.native.finished_at, "native.finished_at");
	const startedAtMs = Date.parse(receipt.native.started_at);
	const finishedAtMs = Date.parse(receipt.native.finished_at);
	if (!Number.isFinite(startedAtMs) || !Number.isFinite(finishedAtMs))
		throw new Error("native timestamps must be ISO-parseable");
	if (finishedAtMs < startedAtMs)
		throw new Error("native finished_at must not precede started_at");
	const setupMs = requireNumber(
		receipt.execution?.setup_ms,
		"execution.setup_ms",
	);
	const totalWallMs = requireNumber(
		receipt.execution?.total_wall_ms,
		"execution.total_wall_ms",
	);
	const executionWallMs = nullableNumber(
		receipt.execution?.execution_wall_ms,
		"execution.execution_wall_ms",
	);
	const gradingWallMs = nullableNumber(
		receipt.execution?.grading_wall_ms,
		"execution.grading_wall_ms",
	);
	const diskBefore = requireNumber(
		receipt.resources?.disk_bytes_before,
		"resources.disk_bytes_before",
	);
	const diskAfter = requireNumber(
		receipt.resources?.disk_bytes_after,
		"resources.disk_bytes_after",
	);
	const outputBytes = requireNumber(
		receipt.resources?.output_bytes,
		"resources.output_bytes",
	);
	const notes = [...(receipt.notes ?? [])];
	notes.push("native-receipt-imported:true");
	notes.push(`native-session-id:${receipt.native.session_id}`);
	notes.push(
		`native-prompt-facts-sha256:${receipt.native.prompt_facts_sha256}`,
	);
	notes.push("native-caps-not-harness-enforced:true");
	notes.push(
		`native-declared-budget:time=${receipt.budget.time_seconds}s,tokens=${receipt.budget.max_tokens ?? "null"},output=${receipt.budget.max_output_bytes},disk=${receipt.budget.max_disk_bytes},tools=${receipt.budget.max_tool_calls}`,
	);
	const spendValid =
		receipt.native.spend_observed === true &&
		receipt.native.actual_spend_usd === 0;
	const freeVerificationValid =
		receipt.native.free_mode_verified === true &&
		receipt.native.free_slot_available_before_start === true &&
		receipt.native.no_paid_fallback_verified === true;
	if (!spendValid)
		notes.push("native-zero-spend-not-confirmed:invalid-for-free-comparison");
	if (!freeVerificationValid)
		notes.push(
			"native-free-mode-not-fully-verified:invalid-for-free-comparison",
		);
	if (receipt.native.tokens_total === null)
		notes.push("native-token-telemetry-unobserved:null");
	if (receipt.native.tool_calls === null)
		notes.push("native-tool-count-unobserved:null");
	const grading = validGrade(receipt.grading) ? receipt.grading : null;
	if (!grading) notes.push("native-grade-invalid-or-missing");
	const capBreaches: string[] = [];
	if (
		typeof receipt.native.tokens_total === "number" &&
		receipt.budget.max_tokens !== null &&
		receipt.native.tokens_total > receipt.budget.max_tokens
	)
		capBreaches.push("tokens");
	if (
		typeof receipt.native.tool_calls === "number" &&
		receipt.native.tool_calls > receipt.budget.max_tool_calls
	)
		capBreaches.push("tool-calls");
	if (
		executionWallMs !== null &&
		executionWallMs > receipt.budget.time_seconds * 1000
	)
		capBreaches.push("wall-time");
	if (
		executionWallMs === null &&
		totalWallMs > receipt.budget.time_seconds * 1000
	)
		notes.push("native-time-cap-unassessable:execution-wall-null");
	if (diskAfter > receipt.budget.max_disk_bytes) capBreaches.push("disk");
	if (outputBytes > receipt.budget.max_output_bytes) capBreaches.push("output");
	if (capBreaches.length > 0)
		notes.push(`native-declared-budget-exceeded:${capBreaches.join("+")}`);
	let status: TrialRecord["status"] = "failed";
	if (!grading || grading.status === "infrastructure_error")
		status = "infrastructure_error";
	else if (
		typeof receipt.native.actual_spend_usd === "number" &&
		receipt.native.actual_spend_usd !== 0
	)
		status = "cap_exceeded";
	else if (!freeVerificationValid) status = "infrastructure_error";
	else if (!spendValid) status = "infrastructure_error";
	else if (receipt.execution.timed_out) status = "timeout";
	else if (capBreaches.length > 0) status = "cap_exceeded";
	else if (grading.pass) status = "passed";
	const treatment = caseDef.treatments[receipt.arm];
	return {
		schema_version: "afol_eval_trial_v1",
		run_id: receipt.run_id,
		trial_id:
			`${receipt.case_id.toLowerCase()}-${receipt.arm}-r${receipt.repetition}-${receipt.native.session_id}`.replace(
				/[^A-Za-z0-9._-]+/g,
				"-",
			),
		case_id: receipt.case_id,
		case_version: caseDef.version,
		category: caseDef.category,
		arm: receipt.arm,
		repetition: receipt.repetition,
		control: receipt.control,
		adapter: {
			kind: "devin-native",
			model: receipt.native.model,
			effort: receipt.native.effort,
			is_deterministic_stub: false,
			live_model: receipt.live_model,
		},
		prompt_sha256: caseDef.prompt_sha256,
		fixture_sha256: caseDef.fixture.sha256,
		afol_runtime_sha256: receipt.afol_runtime_sha256,
		treatment_sha256: treatment?.sha256 ?? null,
		control_sha256:
			receipt.control === "none"
				? null
				: (caseDef.controls[receipt.control]?.sha256 ?? null),
		status,
		failure_class:
			status === "passed"
				? "none"
				: status === "infrastructure_error"
					? "infrastructure"
					: receipt.control === "negative"
						? "control"
						: "agent",
		timing: {
			setup_ms: setupMs,
			execution_wall_ms: executionWallMs,
			grading_wall_ms: gradingWallMs,
			total_wall_ms: totalWallMs,
		},
		resources: {
			cpu_seconds: nullableNumber(
				receipt.resources.cpu_seconds,
				"resources.cpu_seconds",
			),
			max_rss_bytes: nullableNumber(
				receipt.resources.max_rss_bytes,
				"resources.max_rss_bytes",
			),
			disk_bytes_before: diskBefore,
			disk_bytes_after: diskAfter,
			disk_bytes_delta: diskAfter - diskBefore,
			output_bytes: outputBytes,
			reported_cost_usd: receipt.native.actual_spend_usd,
		},
		metrics: {
			source: "native-receipt",
			tokens: { total: receipt.native.tokens_total },
			tools: { total_calls: receipt.native.tool_calls },
			timing: { wall_clock_ms: null },
			acus_consumed: receipt.native.acus_consumed,
			token_source: receipt.native.token_source,
			tool_count_source: receipt.native.tool_count_source,
		},
		grading,
		protected_violations: grading?.protected_violations ?? [],
		notes,
		raw_evidence: {
			events_path: receipt.raw_evidence?.events_path ?? null,
			events_sha256: receipt.raw_evidence?.events_sha256 ?? null,
			adapter_stdout_sha256:
				receipt.raw_evidence?.adapter_stdout_sha256 ?? null,
			adapter_stderr_sha256:
				receipt.raw_evidence?.adapter_stderr_sha256 ?? null,
		},
	};
}

export async function importNativeReceipts(options: {
	profileId: string;
	caseId?: string;
	runId: string;
	outDir: string;
	receipts: NativeReceipt[];
	receiptPaths?: string[];
	harnessRevision?: string | null;
	harnessDirty?: boolean | null;
}): Promise<{ runDir: string; summary: RunSummary; trials: TrialRecord[] }> {
	if (options.receipts.length === 0)
		throw new Error("at least one native receipt is required");
	const manifest = loadManifest();
	const stale = manifestMismatch(manifest);
	if (stale.length > 0) throw new Error(stale.join("\n"));
	const baseProfile = findProfile(manifest, options.profileId);
	if (options.caseId && !baseProfile.case_ids.includes(options.caseId))
		throw new Error(`case filter is not in profile: ${options.caseId}`);
	const profile: EvalProfile = options.caseId
		? { ...baseProfile, case_ids: [options.caseId] }
		: baseProfile;
	const controls = new Set(options.receipts.map((receipt) => receipt.control));
	if (controls.size !== 1)
		throw new Error("all native receipts must use the same control kind");
	const control = [...controls][0] as ControlKind;
	const runFacts = new Set(
		options.receipts.map((receipt) =>
			JSON.stringify([
				receipt.native?.harness,
				receipt.native?.mode,
				receipt.native?.model,
				receipt.native?.effort,
				receipt.live_model,
			]),
		),
	);
	if (runFacts.size !== 1)
		throw new Error(
			"native receipts must share harness, mode, model, effort, and live-model kind",
		);
	const caseFacts = new Map<string, Set<string>>();
	for (const receipt of options.receipts) {
		const facts = JSON.stringify([
			receipt.native?.prompt_facts_sha256,
			receipt.budget
				? [
						receipt.budget.time_seconds,
						receipt.budget.max_tokens,
						receipt.budget.max_output_bytes,
						receipt.budget.max_disk_bytes,
						receipt.budget.max_tool_calls,
					]
				: null,
		]);
		const rows = caseFacts.get(receipt.case_id) ?? new Set<string>();
		rows.add(facts);
		caseFacts.set(receipt.case_id, rows);
	}
	for (const [caseId, facts] of caseFacts)
		if (facts.size !== 1)
			throw new Error(
				`native receipts for ${caseId} must share prompt facts hash and budget`,
			);
	const runtimeByArm = new Map<string, string | null>();
	for (const receipt of options.receipts) {
		const existing = runtimeByArm.get(receipt.arm);
		if (existing === undefined)
			runtimeByArm.set(receipt.arm, receipt.afol_runtime_sha256);
		else if (existing !== receipt.afol_runtime_sha256)
			throw new Error(
				`native receipts disagree on AFOL runtime hash for ${receipt.arm}`,
			);
	}
	const seen = new Set<string>();
	const trials = options.receipts.map((receipt) => {
		if (receipt.run_id !== options.runId)
			throw new Error(
				`receipt run_id ${receipt.run_id} does not match ${options.runId}`,
			);
		if (!profile.case_ids.includes(receipt.case_id))
			throw new Error(`receipt case is not in profile: ${receipt.case_id}`);
		if (!profile.arms.includes(receipt.arm))
			throw new Error(`receipt arm is not in profile: ${receipt.arm}`);
		if (receipt.live_model && receipt.control !== "none")
			throw new Error(
				"live native receipts require control none; controls are stub-only",
			);
		if (!Number.isInteger(receipt.repetition) || receipt.repetition < 1)
			throw new Error("receipt repetition must be a positive integer");
		if (receipt.repetition > profile.repetitions)
			throw new Error(
				`receipt repetition ${receipt.repetition} exceeds profile repetitions ${profile.repetitions}`,
			);
		const key = JSON.stringify([
			receipt.case_id,
			receipt.arm,
			receipt.repetition,
		]);
		if (seen.has(key)) throw new Error(`duplicate native receipt for ${key}`);
		seen.add(key);
		const caseDef = findCase(manifest, receipt.case_id);
		return trialFromReceipt(
			receipt,
			caseDef,
			Math.min(caseDef.timeout_seconds, profile.trial_timeout_seconds),
		);
	});
	const runDir = resolve(join(options.outDir, options.runId));
	if (existsSync(runDir))
		throw new Error(
			`run directory already exists; refusing overwrite: ${runDir}`,
		);
	mkdirSync(join(runDir, "native-receipts"), { recursive: true });
	for (const [index, receiptPath] of (options.receiptPaths ?? []).entries())
		copyFileSync(
			receiptPath,
			join(runDir, "native-receipts", `${index + 1}-${basename(receiptPath)}`),
		);
	const notes = [
		"native importer records externally executed Devin sessions; it does not dispatch agents or enforce process caps",
		"comparison eligibility is determined by comparison v2; missing counterparts remain invalid",
		"native importer does not synthesize wholly missing profile cases:true",
	];
	if (options.caseId) notes.push(`native-case-filter:${options.caseId}`);
	const summary = summarizeNative(
		options.runId,
		profile,
		control,
		manifest.manifest_id,
		trials,
		notes,
		{
			harness_revision: options.harnessRevision ?? null,
			harness_dirty: options.harnessDirty ?? null,
		},
	);
	await writeRunArtifacts(runDir, summary, trials);
	return { runDir, summary, trials };
}

function parseArgs(args: string[]): Options {
	const receiptPaths: string[] = [];
	let profile = "tiny";
	let caseId: string | null = null;
	let runId: string | null = null;
	let outDir = join(process.cwd(), ".afol", "tmp", "afol-eval-native");
	for (let index = 0; index < args.length; index += 1) {
		const take = (): string => {
			const value = args[index + 1];
			if (!value || value.startsWith("--"))
				throw new Error(`missing value for ${args[index]}`);
			index += 1;
			return value;
		};
		if (args[index] === "--profile") profile = take();
		else if (args[index] === "--case-id") caseId = take();
		else if (args[index] === "--run-id") runId = take();
		else if (args[index] === "--out-dir") outDir = take();
		else if (args[index] === "--receipt") receiptPaths.push(take());
		else if (args[index] === "--receipts-dir") {
			const dir = take();
			for (const name of readdirSync(dir).sort())
				if (name.endsWith(".json")) receiptPaths.push(join(dir, name));
		} else throw new Error(`unknown argument: ${args[index]}`);
	}
	if (!runId) throw new Error("import-native requires --run-id");
	if (receiptPaths.length === 0)
		throw new Error("import-native requires --receipt or --receipts-dir");
	return { profile, caseId, runId, outDir, receiptPaths };
}

function commandOutput(argv: string[], cwd: string): string | null {
	try {
		const command = argv[0];
		if (!command) return null;
		return execFileSync(command, argv.slice(1), {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		}).trim();
	} catch {
		return null;
	}
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	const repoRoot = resolve(import.meta.dir, "..", "..");
	const result = await importNativeReceipts({
		profileId: options.profile,
		...(options.caseId ? { caseId: options.caseId } : {}),
		runId: options.runId,
		outDir: options.outDir,
		receipts: options.receiptPaths.map(readReceipt),
		receiptPaths: options.receiptPaths,
		harnessRevision: commandOutput(["git", "rev-parse", "HEAD"], repoRoot),
		harnessDirty:
			commandOutput(["git", "status", "--porcelain"], repoRoot) !== "",
	});
	console.log(
		JSON.stringify(
			{
				run_id: options.runId,
				run_dir: result.runDir,
				passed: result.summary.passed,
				failed: result.summary.failed,
				infrastructure_errors: result.summary.infrastructure_errors,
				cap_exceeded: result.summary.cap_exceeded,
				timeouts: result.summary.timeouts,
				live_model_comparison: result.summary.live_model_comparison,
			},
			null,
			2,
		),
	);
	if (result.summary.infrastructure_errors > 0) process.exitCode = 2;
	else if (
		result.summary.failed > 0 ||
		result.summary.cap_exceeded > 0 ||
		result.summary.timeouts > 0
	)
		process.exitCode = 1;
}

if (import.meta.main) await main();
