import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJson } from "./lib/fsutil";
import type { RunSummary, TrialRecord, TrialStatus } from "./lib/types";

type MetricsShape = {
	tokens?: { total?: number | null };
	timing?: { wall_clock_ms?: number | null };
	tools?: { total_calls?: number | null };
};

type PairValidity =
	| "matched"
	| "missing_counterpart"
	| "duplicate_trials"
	| "provenance_mismatch";

type MetricAggregate = {
	observations: number;
	missing: number;
	mean: number | null;
	min: number | null;
	max: number | null;
	deltas: number[];
};

const CENSORED_STATUSES = new Set<TrialStatus>([
	"timeout",
	"cap_exceeded",
	"infrastructure_error",
]);

function metricsOf(trial: TrialRecord): MetricsShape {
	return typeof trial.metrics === "object" && trial.metrics !== null
		? (trial.metrics as MetricsShape)
		: {};
}

function numberOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function delta(
	afol: TrialRecord | undefined,
	vanilla: TrialRecord | undefined,
	selector: (trial: TrialRecord) => number | null,
): number | null {
	if (!afol || !vanilla) return null;
	const afolValue = selector(afol);
	const vanillaValue = selector(vanilla);
	return afolValue === null || vanillaValue === null
		? null
		: afolValue - vanillaValue;
}

function booleanDelta(
	afol: boolean | null,
	vanilla: boolean | null,
): number | null {
	if (afol === null || vanilla === null) return null;
	return (afol ? 100 : 0) - (vanilla ? 100 : 0);
}

function strictPass(trial: TrialRecord | undefined): boolean | null {
	return trial ? trial.status === "passed" : null;
}

function behavioralPass(trial: TrialRecord | undefined): boolean | null {
	return trial?.grading?.pass ?? null;
}

function mean(values: number[]): number | null {
	if (values.length === 0) return null;
	return Number(
		(values.reduce((total, value) => total + value, 0) / values.length).toFixed(
			6,
		),
	);
}

function aggregateMetric(values: Array<number | null>): MetricAggregate {
	const observed = values.filter((value): value is number => value !== null);
	return {
		observations: observed.length,
		missing: values.length - observed.length,
		mean: mean(observed),
		min: observed.length > 0 ? Math.min(...observed) : null,
		max: observed.length > 0 ? Math.max(...observed) : null,
		deltas: observed,
	};
}

function pairKey(trial: TrialRecord): string {
	return JSON.stringify([trial.run_id, trial.case_id, trial.repetition]);
}

function provenanceMismatches(rows: TrialRecord[]): string[] {
	const fields: Array<[string, (trial: TrialRecord) => unknown]> = [
		["case_version", (trial) => trial.case_version],
		["control", (trial) => trial.control],
		["control_sha256", (trial) => trial.control_sha256],
		["prompt_sha256", (trial) => trial.prompt_sha256],
		["fixture_sha256", (trial) => trial.fixture_sha256],
		["adapter.kind", (trial) => trial.adapter.kind],
		["adapter.model", (trial) => trial.adapter.model],
		["adapter.effort", (trial) => trial.adapter.effort],
	];
	return fields
		.filter(([, selector]) => {
			const values = new Set(
				rows.map((trial) => JSON.stringify(selector(trial))),
			);
			return values.size > 1;
		})
		.map(([name]) => name);
}

function sortTrialIds(trials: TrialRecord[]): string[] {
	return trials.map((trial) => trial.trial_id).sort();
}

function executionWall(trial: TrialRecord): number | null {
	return numberOrNull(trial.timing.execution_wall_ms);
}

function totalWall(trial: TrialRecord): number | null {
	return numberOrNull(trial.timing.total_wall_ms);
}

function normalizedEventWall(trial: TrialRecord): number | null {
	return numberOrNull(metricsOf(trial).timing?.wall_clock_ms);
}

function tokenTotal(trial: TrialRecord): number | null {
	return numberOrNull(metricsOf(trial).tokens?.total);
}

function toolCalls(trial: TrialRecord): number | null {
	return numberOrNull(metricsOf(trial).tools?.total_calls);
}

function reportedCost(trial: TrialRecord): number | null {
	return numberOrNull(trial.resources.reported_cost_usd);
}

function buildPairRecord(key: string, rows: TrialRecord[]) {
	const vanillaRows = rows.filter((trial) => trial.arm === "vanilla");
	const afolRows = rows.filter((trial) => trial.arm === "afol");
	const vanilla = vanillaRows.length === 1 ? vanillaRows[0] : undefined;
	const afol = afolRows.length === 1 ? afolRows[0] : undefined;
	const duplicateArms = [
		vanillaRows.length > 1 ? "vanilla" : null,
		afolRows.length > 1 ? "afol" : null,
	].filter((arm): arm is string => arm !== null);
	const missingArms = [
		vanillaRows.length === 0 ? "vanilla" : null,
		afolRows.length === 0 ? "afol" : null,
	].filter((arm): arm is string => arm !== null);
	const mismatches = provenanceMismatches(rows);
	const validity: PairValidity =
		duplicateArms.length > 0
			? "duplicate_trials"
			: missingArms.length > 0
				? "missing_counterpart"
				: mismatches.length > 0
					? "provenance_mismatch"
					: "matched";
	const matched = validity === "matched";
	const vanillaStrict = strictPass(vanilla);
	const afolStrict = strictPass(afol);
	const vanillaBehavioral = behavioralPass(vanilla);
	const afolBehavioral = behavioralPass(afol);
	const censoredStatuses = rows
		.filter((trial) => CENSORED_STATUSES.has(trial.status))
		.map((trial) => `${trial.arm}:${trial.status}`)
		.sort();
	return {
		pair_key: key,
		case_id: rows[0]?.case_id ?? null,
		case_version: rows[0]?.case_version ?? null,
		category: rows[0]?.category ?? null,
		repetition: rows[0]?.repetition ?? null,
		run_id: rows[0]?.run_id ?? null,
		control: rows[0]?.control ?? null,
		validity,
		matched,
		missing_arms: missingArms,
		duplicate_arms: duplicateArms,
		provenance_mismatches: mismatches,
		trial_ids: {
			vanilla: sortTrialIds(vanillaRows),
			afol: sortTrialIds(afolRows),
		},
		strict: {
			vanilla_status: vanilla?.status ?? null,
			afol_status: afol?.status ?? null,
			vanilla_pass: vanillaStrict,
			afol_pass: afolStrict,
			both_passed: vanillaStrict === true && afolStrict === true,
			pass_delta_pp: matched ? booleanDelta(afolStrict, vanillaStrict) : null,
		},
		behavioral: {
			vanilla_pass: vanillaBehavioral,
			afol_pass: afolBehavioral,
			both_passed: vanillaBehavioral === true && afolBehavioral === true,
			pass_delta_pp: matched
				? booleanDelta(afolBehavioral, vanillaBehavioral)
				: null,
		},
		censoring: {
			censored: censoredStatuses.length > 0,
			states: censoredStatuses,
			incomplete_or_invalid_reason: matched
				? null
				: duplicateArms.length > 0
					? "duplicate_trials"
					: missingArms.length > 0
						? "missing_counterpart"
						: "provenance_mismatch",
		},
		timing_delta_ms: {
			execution_wall: matched ? delta(afol, vanilla, executionWall) : null,
			total_wall: matched ? delta(afol, vanilla, totalWall) : null,
			normalized_event: matched
				? delta(afol, vanilla, normalizedEventWall)
				: null,
		},
		metric_deltas: {
			tokens_total: matched ? delta(afol, vanilla, tokenTotal) : null,
			tool_calls: matched ? delta(afol, vanilla, toolCalls) : null,
			reported_cost_usd: matched ? delta(afol, vanilla, reportedCost) : null,
		},
	};
}

type PairRecord = ReturnType<typeof buildPairRecord>;

function countPairs(
	pairs: PairRecord[],
	predicate: (pair: PairRecord) => boolean,
): number {
	return pairs.filter(predicate).length;
}

function buildCaseSummary(caseId: string, rows: PairRecord[]) {
	const matchedPairs = rows.filter((pair) => pair.matched);
	const strictSuccessPairs = matchedPairs.filter(
		(pair) => pair.strict.both_passed,
	);
	const strictDeltas = matchedPairs
		.map((pair) => pair.strict.pass_delta_pp)
		.filter((value): value is number => value !== null);
	const behavioralRows = matchedPairs.filter(
		(pair) =>
			pair.behavioral.vanilla_pass !== null &&
			pair.behavioral.afol_pass !== null,
	);
	const behavioralDeltas = behavioralRows
		.map((pair) => pair.behavioral.pass_delta_pp)
		.filter((value): value is number => value !== null);
	return {
		case_id: caseId,
		category: rows[0]?.category ?? null,
		repetitions_observed: new Set(rows.map((pair) => pair.repetition)).size,
		pair_groups: rows.length,
		matched_pairs: matchedPairs.length,
		missing_counterpart_pairs: countPairs(
			rows,
			(pair) => pair.missing_arms.length > 0,
		),
		duplicate_pair_groups: countPairs(
			rows,
			(pair) => pair.duplicate_arms.length > 0,
		),
		provenance_mismatch_pairs: countPairs(
			rows,
			(pair) => pair.validity === "provenance_mismatch",
		),
		invalid_pair_groups: rows.length - matchedPairs.length,
		strict: {
			denominator_pairs: matchedPairs.length,
			vanilla_passes: countPairs(
				matchedPairs,
				(pair) => pair.strict.vanilla_pass === true,
			),
			afol_passes: countPairs(
				matchedPairs,
				(pair) => pair.strict.afol_pass === true,
			),
			both_passed_pairs: strictSuccessPairs.length,
			mean_pass_delta_pp: mean(strictDeltas),
			ordinary_failure_pairs: countPairs(
				matchedPairs,
				(pair) =>
					pair.strict.vanilla_status === "failed" ||
					pair.strict.afol_status === "failed",
			),
			timeout_pairs: countPairs(
				matchedPairs,
				(pair) =>
					pair.strict.vanilla_status === "timeout" ||
					pair.strict.afol_status === "timeout",
			),
			cap_exceeded_pairs: countPairs(
				matchedPairs,
				(pair) =>
					pair.strict.vanilla_status === "cap_exceeded" ||
					pair.strict.afol_status === "cap_exceeded",
			),
			infrastructure_error_pairs: countPairs(
				matchedPairs,
				(pair) =>
					pair.strict.vanilla_status === "infrastructure_error" ||
					pair.strict.afol_status === "infrastructure_error",
			),
			censored_pairs: countPairs(
				matchedPairs,
				(pair) => pair.censoring.censored,
			),
		},
		behavioral: {
			denominator_pairs: behavioralRows.length,
			missing_pairs: matchedPairs.length - behavioralRows.length,
			vanilla_passes: countPairs(
				behavioralRows,
				(pair) => pair.behavioral.vanilla_pass === true,
			),
			afol_passes: countPairs(
				behavioralRows,
				(pair) => pair.behavioral.afol_pass === true,
			),
			both_passed_pairs: countPairs(
				behavioralRows,
				(pair) => pair.behavioral.both_passed,
			),
			mean_pass_delta_pp: mean(behavioralDeltas),
		},
		success_conditioned_metrics: {
			denominator_pairs: strictSuccessPairs.length,
			execution_wall_delta_ms: aggregateMetric(
				strictSuccessPairs.map((pair) => pair.timing_delta_ms.execution_wall),
			),
			total_wall_delta_ms: aggregateMetric(
				strictSuccessPairs.map((pair) => pair.timing_delta_ms.total_wall),
			),
			normalized_event_wall_delta_ms: aggregateMetric(
				strictSuccessPairs.map((pair) => pair.timing_delta_ms.normalized_event),
			),
			tokens_total_delta: aggregateMetric(
				strictSuccessPairs.map((pair) => pair.metric_deltas.tokens_total),
			),
			tool_calls_delta: aggregateMetric(
				strictSuccessPairs.map((pair) => pair.metric_deltas.tool_calls),
			),
			reported_cost_usd_delta: aggregateMetric(
				strictSuccessPairs.map((pair) => pair.metric_deltas.reported_cost_usd),
			),
		},
	};
}

export function buildComparison(trials: TrialRecord[]) {
	const groups = new Map<string, TrialRecord[]>();
	for (const trial of trials) {
		const key = pairKey(trial);
		const rows = groups.get(key) ?? [];
		rows.push(trial);
		groups.set(key, rows);
	}
	const pairs = [...groups.entries()]
		.map(([key, rows]) => buildPairRecord(key, rows))
		.sort((a, b) =>
			`${a.case_id}:${a.repetition}:${a.run_id}`.localeCompare(
				`${b.case_id}:${b.repetition}:${b.run_id}`,
			),
		);
	const caseIds = [
		...new Set(
			pairs
				.map((pair) => pair.case_id)
				.filter((caseId): caseId is string => caseId !== null),
		),
	].sort();
	return {
		schema_version: "afol_eval_comparison_v2",
		trials: trials.length,
		pair_groups: pairs.length,
		matched_pairs: countPairs(pairs, (pair) => pair.matched),
		missing_counterpart_pairs: countPairs(
			pairs,
			(pair) => pair.missing_arms.length > 0,
		),
		duplicate_pair_groups: countPairs(
			pairs,
			(pair) => pair.duplicate_arms.length > 0,
		),
		provenance_mismatch_pairs: countPairs(
			pairs,
			(pair) => pair.validity === "provenance_mismatch",
		),
		invalid_pair_groups: countPairs(pairs, (pair) => !pair.matched),
		pairs,
		cases: caseIds.map((caseId) =>
			buildCaseSummary(
				caseId,
				pairs.filter((pair) => pair.case_id === caseId),
			),
		),
	};
}

function csvCell(value: unknown): string {
	if (value === null || value === undefined) return "";
	const text = String(value);
	return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function trialsCsv(trials: TrialRecord[]): string {
	const header = [
		"run_id",
		"trial_id",
		"case_id",
		"category",
		"arm",
		"repetition",
		"control",
		"adapter",
		"model",
		"status",
		"strict_pass",
		"behavioral_pass",
		"failure_class",
		"total_wall_ms",
		"execution_wall_ms",
		"normalized_event_wall_ms",
		"grading_wall_ms",
		"cpu_seconds",
		"max_rss_bytes",
		"disk_bytes_delta",
		"tokens_total",
		"reported_cost_usd",
		"tool_calls",
		"protected_violations",
		"notes",
	];
	const lines = trials.map((trial) => {
		const metrics = metricsOf(trial);
		return [
			trial.run_id,
			trial.trial_id,
			trial.case_id,
			trial.category,
			trial.arm,
			trial.repetition,
			trial.control,
			trial.adapter.kind,
			trial.adapter.model,
			trial.status,
			trial.status === "passed",
			trial.grading?.pass ?? null,
			trial.failure_class,
			trial.timing.total_wall_ms,
			trial.timing.execution_wall_ms,
			metrics.timing?.wall_clock_ms ?? null,
			trial.timing.grading_wall_ms,
			trial.resources.cpu_seconds,
			trial.resources.max_rss_bytes,
			trial.resources.disk_bytes_delta,
			metrics.tokens?.total ?? null,
			trial.resources.reported_cost_usd,
			metrics.tools?.total_calls ?? null,
			trial.protected_violations.join(";"),
			trial.notes.join(";"),
		]
			.map(csvCell)
			.join(",");
	});
	return `${header.join(",")}\n${lines.join("\n")}\n`;
}

function htmlEscape(value: unknown): string {
	return String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

export function scorecardHtml(
	summary: RunSummary,
	trials: TrialRecord[],
): string {
	const comparison = buildComparison(trials);
	const comparisonRows = comparison.pairs
		.map(
			(row) =>
				`<tr><td>${htmlEscape(row.case_id)}</td><td>${htmlEscape(row.repetition)}</td><td>${htmlEscape(row.validity)}</td><td>${htmlEscape(row.strict.vanilla_status)}</td><td>${htmlEscape(row.strict.afol_status)}</td><td>${htmlEscape(row.behavioral.vanilla_pass)}</td><td>${htmlEscape(row.behavioral.afol_pass)}</td><td>${htmlEscape(row.strict.pass_delta_pp)}</td><td>${htmlEscape(row.behavioral.pass_delta_pp)}</td><td>${htmlEscape(row.metric_deltas.tokens_total)}</td><td>${htmlEscape(row.metric_deltas.reported_cost_usd)}</td><td>${htmlEscape(row.timing_delta_ms.execution_wall)}</td><td>${htmlEscape(row.timing_delta_ms.total_wall)}</td><td>${htmlEscape(row.timing_delta_ms.normalized_event)}</td><td>${htmlEscape(row.metric_deltas.tool_calls)}</td></tr>`,
		)
		.join("\n");
	const aggregateRows = comparison.cases
		.map((row) => {
			const metrics = row.success_conditioned_metrics;
			return `<tr><td>${htmlEscape(row.case_id)}</td><td>${htmlEscape(row.matched_pairs)}</td><td>${htmlEscape(row.invalid_pair_groups)}</td><td>${htmlEscape(row.strict.both_passed_pairs)}</td><td>${htmlEscape(row.strict.censored_pairs)}</td><td>${htmlEscape(row.strict.mean_pass_delta_pp)}</td><td>${htmlEscape(row.behavioral.mean_pass_delta_pp)}</td><td>${htmlEscape(metrics.execution_wall_delta_ms.mean)}</td><td>${htmlEscape(metrics.total_wall_delta_ms.mean)}</td><td>${htmlEscape(metrics.normalized_event_wall_delta_ms.mean)}</td><td>${htmlEscape(metrics.tokens_total_delta.mean)}</td><td>${htmlEscape(metrics.tool_calls_delta.mean)}</td></tr>`;
		})
		.join("\n");
	const trialRows = trials
		.map((trial) => {
			const metrics = metricsOf(trial);
			return `<tr><td>${htmlEscape(trial.case_id)}</td><td>${htmlEscape(trial.arm)}</td><td>${htmlEscape(trial.repetition)}</td><td>${htmlEscape(trial.status)}</td><td>${htmlEscape(trial.status === "passed")}</td><td>${htmlEscape(trial.grading?.pass ?? null)}</td><td>${htmlEscape(metrics.tokens?.total ?? "null")}</td><td>${htmlEscape(trial.resources.reported_cost_usd ?? "null")}</td><td>${htmlEscape(metrics.tools?.total_calls ?? "null")}</td><td>${htmlEscape(trial.timing.execution_wall_ms ?? "null")}</td><td>${htmlEscape(trial.timing.total_wall_ms)}</td><td>${htmlEscape(metrics.timing?.wall_clock_ms ?? "null")}</td><td>${htmlEscape(trial.resources.disk_bytes_delta)}</td><td>${htmlEscape(trial.protected_violations.join("; "))}</td></tr>`;
		})
		.join("\n");
	return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>AFOL agent eval ${htmlEscape(summary.run_id)}</title><style>body{font-family:system-ui,sans-serif;margin:2rem;color:#1f2937}table{border-collapse:collapse;margin:1rem 0;width:100%}td,th{border:1px solid #d1d5db;padding:.35rem;text-align:left}th{background:#f3f4f6}.warn{background:#fff7ed;padding:.75rem;border:1px solid #fdba74}code{background:#f3f4f6;padding:.1rem .25rem}</style></head>
<body>
<h1>AFOL agent evaluation scorecard</h1>
<p><strong>Run:</strong> <code>${htmlEscape(summary.run_id)}</code> · <strong>Profile:</strong> ${htmlEscape(summary.profile)} · <strong>Adapter:</strong> ${htmlEscape(summary.adapter)} · <strong>Control:</strong> ${htmlEscape(summary.control)}</p>
<p class="warn"><strong>${summary.live_model_comparison ? "Live model comparison." : "Not a live model comparison."}</strong> ${htmlEscape(summary.live_model_reason)}</p>
<h2>Totals</h2>
<ul><li>Trials: ${summary.total_trials}</li><li>Passed: ${summary.passed}</li><li>Failed: ${summary.failed}</li><li>Infrastructure errors: ${summary.infrastructure_errors}</li><li>Timeouts: ${summary.timeouts}</li><li>Cap exceeded: ${summary.cap_exceeded}</li><li>Matched pairs: ${comparison.matched_pairs}</li><li>Invalid pair groups: ${comparison.invalid_pair_groups}</li><li>Missing counterpart pairs: ${comparison.missing_counterpart_pairs}</li><li>Duplicate pair groups: ${comparison.duplicate_pair_groups}</li><li>Provenance mismatch pairs: ${comparison.provenance_mismatch_pairs}</li></ul>
<h2>Per-case aggregate comparison</h2>
<table><thead><tr><th>Case</th><th>Matched pairs</th><th>Invalid pair groups</th><th>Both strict pass</th><th>Censored pairs</th><th>Mean Δ strict pp</th><th>Mean Δ behavioral pp</th><th>Mean Δ execution ms</th><th>Mean Δ total ms</th><th>Mean Δ normalized-event ms</th><th>Mean Δ tokens</th><th>Mean Δ tool calls</th></tr></thead><tbody>
${aggregateRows}
</tbody></table>
<h2>Per-pair comparison</h2>
<table><thead><tr><th>Case</th><th>Repetition</th><th>Validity</th><th>Vanilla strict</th><th>AFOL strict</th><th>Vanilla behavioral</th><th>AFOL behavioral</th><th>Δ strict pp</th><th>Δ behavioral pp</th><th>Δ tokens</th><th>Δ cost USD</th><th>Δ execution ms</th><th>Δ total ms</th><th>Δ normalized-event ms</th><th>Δ tool calls</th></tr></thead><tbody>
${comparisonRows}
</tbody></table>
<h2>Trials</h2>
<table><thead><tr><th>Case</th><th>Arm</th><th>Repetition</th><th>Status</th><th>Strict pass</th><th>Behavioral pass</th><th>Tokens</th><th>Cost USD</th><th>Tool calls</th><th>Execution wall ms</th><th>Total wall ms</th><th>Normalized-event wall ms</th><th>Disk bytes</th><th>Protected violations</th></tr></thead><tbody>
${trialRows}
</tbody></table>
<p>Null means unobserved. Strict pass is the trial status; behavioral pass is the independent grader outcome. Metric aggregates are conditioned on both arms passing strictly. Deterministic stub token values are harness-control zeros and are never provider usage.</p>
</body></html>\n`;
}

export async function writeRunArtifacts(
	runDir: string,
	summary: RunSummary,
	trials: TrialRecord[],
): Promise<void> {
	writeJson(join(runDir, "summary.json"), summary);
	writeJson(join(runDir, "trials.json"), trials);
	writeJson(join(runDir, "comparison.json"), buildComparison(trials));
	await Bun.write(join(runDir, "trials.csv"), trialsCsv(trials));
	await Bun.write(
		join(runDir, "scorecard.html"),
		scorecardHtml(summary, trials),
	);
}

export function readRun(runDir: string): {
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
