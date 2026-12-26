import { describe, expect, test } from "bun:test";
import {
	canonicalizeLogSummary,
	closeMarkdownText,
	readLogSummary,
	renderCloseReport,
} from "../services/workbench/close-report";
import type { TaskRow } from "../services/workbench/lifecycle";
import type { EvidenceEntry } from "../services/workbench/types";

const DUPLICATE_SUMMARY_LOG = [
	"# Log",
	"",
	"## Summary",
	"old",
	"",
	"## Summary",
	"second",
	"",
	"## Notes",
	"keep",
	"",
].join("\n");

function evidence(id: string, attempt: number, taskId = "T-01"): EvidenceEntry {
	return {
		id,
		task_id: taskId,
		created_at: "2026-09-07T00:00:00.000Z",
		command: "bun test",
		result: "passed",
		provenance: "observed",
		exit_code: 0,
		attempt,
	};
}

describe("close report helpers", () => {
	test("reads the first summary and canonicalizes duplicate sections exactly", () => {
		expect(readLogSummary(DUPLICATE_SUMMARY_LOG)).toBe("old");
		expect(canonicalizeLogSummary(DUPLICATE_SUMMARY_LOG, "new summary")).toBe(
			"# Log\n## Summary\n\nnew summary\n\n## Notes\nkeep\n",
		);
	});

	test("renders only current-attempt evidence as authorizing", () => {
		const task: TaskRow = {
			line: "| T-01 | done | owner | attempt=2 |",
			taskId: "T-01",
			state: "done",
			owner: "owner",
			notes: "attempt=2",
			attempt: 2,
		};
		const report = renderCloseReport(
			"260907_0000_close-report",
			[task],
			[evidence("E-old", 1), evidence("E-current", 2)],
			"declared: close verified",
		);

		expect(report).toBe(
			"# Report: 260907_0000_close-report\n\n" +
				"## Summary\n" +
				"declared: close verified\n\n" +
				"## Tasks\n" +
				"- T-01: done\n\n" +
				"## Evidence\n" +
				"- T-01 attempt=1 evidence_id=E-old: passed (bun test; exit_code=0)\n" +
				"- T-01 attempt=2 evidence_id=E-current authorizing: passed (bun test; exit_code=0)\n",
		);
	});

	test("indexes large boards while preserving current-attempt authorization", () => {
		const tasks: TaskRow[] = Array.from({ length: 65 }, (_, index) => {
			const taskId = `T-${String(index + 1).padStart(2, "0")}`;
			return {
				line: `| ${taskId} | done | owner | attempt=1 |`,
				taskId,
				state: "done",
				owner: "owner",
				notes: "attempt=1",
				attempt: 1,
			};
		});
		const entries = tasks.flatMap((task) => [
			evidence(`E-old-${task.taskId}`, 0, task.taskId),
			evidence(`E-current-${task.taskId}`, 1, task.taskId),
		]);

		const report = renderCloseReport("large-board", tasks, entries, "summary");

		expect(report.match(/ authorizing/g)).toHaveLength(65);
		expect(report).toContain("evidence_id=E-current-T-32 authorizing");
		expect(report).not.toContain("evidence_id=E-old-T-32 authorizing");
	});

	test("keeps close markdown normalization byte-stable", () => {
		expect(closeMarkdownText("## Heading\nbody\r\nnext")).toBe(
			"### Heading body next",
		);
	});
});
