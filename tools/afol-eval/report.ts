import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJson } from "./lib/fsutil";
import type { RunSummary, TrialRecord } from "./lib/types";

type MetricsShape = {
	tokens?: { total?: number | null };
	timing?: { wall_clock_ms?: number | null };
	tools?: { total_calls?: number };
};

function metricsOf(trial: TrialRecord): MetricsShape {
	return typeof trial.metrics === "object" && trial.metrics !== null
		? (trial.metrics as MetricsShape)
		: {};
}

export function buildComparison(trials: TrialRecord[]) {
	const cases = [...new Set(trials.map((trial) => trial.case_id))].sort();
	return cases.map((caseId) => {
		const rows = trials.filter((trial) => trial.case_id === caseId);
		const vanilla = rows.find((trial) => trial.arm === "vanilla");
		const afol = rows.find((trial) => trial.arm === "afol");
		const metricDelta = (
			selector: (shape: MetricsShape) => number | null | undefined,
		) => {
			if (!vanilla || !afol) return null;
			const a = selector(metricsOf(afol));
			const b = selector(metricsOf(vanilla));
			return typeof a === "number" && typeof b === "number" ? a - b : null;
		};
		return {
			case_id: caseId,
			category: rows[0]?.category ?? null,
			vanilla_status: vanilla?.status ?? null,
			afol_status: afol?.status ?? null,
			vanilla_pass: vanilla?.grading?.pass ?? false,
			afol_pass: afol?.grading?.pass ?? false,
			pass_delta_pp:
				vanilla && afol
					? (afol.grading?.pass ? 100 : 0) - (vanilla.grading?.pass ? 100 : 0)
					: null,
			cost_delta_usd:
				typeof afol?.resources.reported_cost_usd === "number" &&
				typeof vanilla?.resources.reported_cost_usd === "number"
					? afol.resources.reported_cost_usd -
						vanilla.resources.reported_cost_usd
					: null,
			token_delta: metricDelta((shape) => shape.tokens?.total),
			wall_time_delta_ms: metricDelta((shape) => shape.timing?.wall_clock_ms),
			tool_call_delta: metricDelta((shape) => shape.tools?.total_calls),
		};
	});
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
		"pass",
		"failure_class",
		"total_wall_ms",
		"execution_wall_ms",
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
			trial.grading?.pass ?? false,
			trial.failure_class,
			trial.timing.total_wall_ms,
			trial.timing.execution_wall_ms,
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
	const comparisonRows = comparison
		.map(
			(row) =>
				`<tr><td>${htmlEscape(row.case_id)}</td><td>${htmlEscape(row.category)}</td><td>${htmlEscape(row.vanilla_status)}</td><td>${htmlEscape(row.afol_status)}</td><td>${htmlEscape(row.pass_delta_pp)}</td><td>${htmlEscape(row.token_delta)}</td><td>${htmlEscape(row.cost_delta_usd)}</td><td>${htmlEscape(row.wall_time_delta_ms)}</td><td>${htmlEscape(row.tool_call_delta)}</td></tr>`,
		)
		.join("\n");
	const trialRows = trials
		.map((trial) => {
			const metrics = metricsOf(trial);
			return `<tr><td>${htmlEscape(trial.case_id)}</td><td>${htmlEscape(trial.arm)}</td><td>${htmlEscape(trial.status)}</td><td>${htmlEscape(trial.grading?.pass ?? false)}</td><td>${htmlEscape(metrics.tokens?.total ?? "null")}</td><td>${htmlEscape(trial.resources.reported_cost_usd ?? "null")}</td><td>${htmlEscape(metrics.tools?.total_calls ?? "null")}</td><td>${htmlEscape(trial.timing.total_wall_ms)}</td><td>${htmlEscape(trial.resources.disk_bytes_delta)}</td><td>${htmlEscape(trial.protected_violations.join("; "))}</td></tr>`;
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
<ul><li>Trials: ${summary.total_trials}</li><li>Passed: ${summary.passed}</li><li>Failed: ${summary.failed}</li><li>Infrastructure errors: ${summary.infrastructure_errors}</li><li>Timeouts: ${summary.timeouts}</li><li>Cap exceeded: ${summary.cap_exceeded}</li></ul>
<h2>Paired case comparison</h2>
<table><thead><tr><th>Case</th><th>Category</th><th>Vanilla</th><th>AFOL</th><th>Δ pass pp</th><th>Δ tokens</th><th>Δ cost USD</th><th>Δ wall ms</th><th>Δ tool calls</th></tr></thead><tbody>
${comparisonRows}
</tbody></table>
<h2>Trials</h2>
<table><thead><tr><th>Case</th><th>Arm</th><th>Status</th><th>Pass</th><th>Tokens</th><th>Cost USD</th><th>Tool calls</th><th>Wall ms</th><th>Disk bytes</th><th>Protected violations</th></tr></thead><tbody>
${trialRows}
</tbody></table>
<p>Null means unobserved. Deterministic stub token values are harness-control zeros and are never provider usage.</p>
</body></html>\n`;
}

export function writeRunArtifacts(
	runDir: string,
	summary: RunSummary,
	trials: TrialRecord[],
): void {
	writeJson(join(runDir, "summary.json"), summary);
	writeJson(join(runDir, "trials.json"), trials);
	writeJson(join(runDir, "comparison.json"), buildComparison(trials));
	Bun.write(join(runDir, "trials.csv"), trialsCsv(trials));
	Bun.write(join(runDir, "scorecard.html"), scorecardHtml(summary, trials));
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
