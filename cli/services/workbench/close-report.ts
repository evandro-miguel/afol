import type { TaskRow } from "./lifecycle";
import type { EvidenceEntry } from "./types";
import {
	type CompletionPolicy,
	completionPolicyFromNotes,
	type EvidenceCompletionAuthorization,
	evidenceCompletionAuthorization,
	reduceEvidenceCompletionAuthorization,
} from "./verify";

export function readLogSummary(content: string): string | null {
	const lines = content.split(/\r?\n/);
	const start = lines.findIndex((line) => /^##\s+Summary\s*$/.test(line));
	if (start < 0) {
		return null;
	}
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^##\s+/.test(line));
	const summary = rest
		.slice(0, end < 0 ? undefined : end)
		.join("\n")
		.trim();
	return summary || null;
}

export function closeMarkdownText(value: string): string {
	return value.replace(/\r?\n/g, " ").replace(/^##\s+/gm, "### ");
}

export function canonicalizeLogSummary(
	content: string,
	summary: string,
): string {
	const lines = content.split(/\r?\n/);
	const output: string[] = [];
	let found = false;
	let skipping = false;
	for (const line of lines) {
		if (/^##\s+Summary\s*$/.test(line)) {
			if (!found) {
				while (output.at(-1) === "") {
					output.pop();
				}
				output.push("## Summary", "", summary);
				found = true;
			}
			skipping = true;
			continue;
		}
		if (skipping) {
			if (!/^##\s+/.test(line)) {
				continue;
			}
			skipping = false;
			if (output.at(-1) !== "") {
				output.push("");
			}
		}
		output.push(line);
	}
	if (!found) {
		while (output.at(-1) === "") {
			output.pop();
		}
		output.push("", "## Summary", "", summary);
	}
	return `${output.join("\n").replace(/\n+$/g, "")}\n`;
}

export function renderCloseReport(
	session: string,
	taskRows: TaskRow[],
	evidence: EvidenceEntry[],
	summary: string,
): string {
	const authorizingEvidenceIds = new Set<string>();
	if (taskRows.length * evidence.length <= 4096) {
		for (const row of taskRows) {
			const authorization = evidenceCompletionAuthorization(
				evidence.filter(
					(entry) =>
						entry.task_id === row.taskId &&
						(entry.attempt ?? 0) === row.attempt,
				),
				completionPolicyFromNotes(row.notes),
			);
			if (authorization.status === "passed" && authorization.evidenceId) {
				authorizingEvidenceIds.add(authorization.evidenceId);
			}
		}
	} else {
		const policies: CompletionPolicy[] = taskRows.map((row) =>
			completionPolicyFromNotes(row.notes),
		);
		const attempts = taskRows.map((row) => row.attempt);
		const authorizations: EvidenceCompletionAuthorization[] = taskRows.map(
			() => ({ status: "missing" }),
		);
		const rowIndexesByTask = new Map<string, number | number[]>();
		for (const [index, row] of taskRows.entries()) {
			const existing = rowIndexesByTask.get(row.taskId);
			if (existing === undefined) {
				rowIndexesByTask.set(row.taskId, index);
			} else if (typeof existing === "number") {
				rowIndexesByTask.set(row.taskId, [existing, index]);
			} else {
				existing.push(index);
			}
		}
		for (const entry of evidence) {
			const rowIndexes = rowIndexesByTask.get(entry.task_id);
			if (rowIndexes === undefined) continue;
			const reduceRow = (index: number): void => {
				if (attempts[index] !== (entry.attempt ?? 0)) return;
				const authorization = authorizations[index];
				const policy = policies[index];
				if (!authorization || !policy) return;
				authorizations[index] = reduceEvidenceCompletionAuthorization(
					authorization,
					entry,
					policy,
				);
			};
			if (typeof rowIndexes === "number") {
				reduceRow(rowIndexes);
			} else {
				for (const index of rowIndexes) {
					reduceRow(index);
				}
			}
		}
		for (const authorization of authorizations) {
			if (authorization.status === "passed" && authorization.evidenceId) {
				authorizingEvidenceIds.add(authorization.evidenceId);
			}
		}
	}
	const lines = [
		`# Report: ${session}`,
		"",
		"## Summary",
		closeMarkdownText(summary),
		"",
		"## Tasks",
		...taskRows.map((row) => `- ${row.taskId}: ${row.state}`),
		"",
		"## Evidence",
		...evidence.map(
			(entry) =>
				`- ${entry.task_id} attempt=${entry.attempt ?? 0} evidence_id=${entry.id}${authorizingEvidenceIds.has(entry.id) ? " authorizing" : ""}: ${entry.provenance === "observed" ? "" : "declared "}${closeMarkdownText(entry.result)} (${closeMarkdownText(entry.command)}; exit_code=${entry.exit_code ?? "n/a"})`,
		),
	];
	return `${lines.join("\n").replace(/\n+$/g, "")}\n`;
}
