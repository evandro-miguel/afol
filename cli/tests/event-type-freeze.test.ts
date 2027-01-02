import { describe, expect, test } from "bun:test";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Every workbench event type the new code may WRITE must be in the list
 * the owner's installed afol (6861ca1) accepts. New types break rollback:
 * the old validator rejects the whole ledger. Reading extra types (e.g.
 * workbench.discard in the schema sets) is fine — this guards writes only. */
const FROZEN_WRITABLE_TYPES = new Set([
	"workbench.new",
	"workbench.start_task",
	"workbench.transition_task",
	"workbench.record_evidence",
	"workbench.mark_done",
	"workbench.append_log",
	"workbench.close",
	"workbench.archive",
	"workbench.restore",
]);

describe("writable event types are frozen at 6861ca1", () => {
	test("every appendWorkbenchEvent type is in the frozen list", () => {
		const files = globSync(join(process.cwd(), "cli", "**", "*.ts")).filter(
			(f) => !f.includes("/tests/") && !f.includes("\\tests\\"),
		);
		const written = new Set<string>();
		for (const file of files) {
			const text = readFileSync(file, "utf8");
			const lines = text.split("\n");
			for (let i = 0; i < lines.length; i++) {
				if (!lines[i]?.includes("appendWorkbenchEvent")) continue;
				const window = lines.slice(i, i + 8).join("\n");
				const match = window.match(/type:\s*"(workbench\.[a-z_]+)"/);
				if (match?.[1]) written.add(match[1]);
			}
		}
		expect(written.size).toBeGreaterThan(0);
		for (const type of written) {
			expect(
				FROZEN_WRITABLE_TYPES.has(type ?? ""),
				`${type} is written but not in the frozen 6861ca1 list — it would break rollback`,
			).toBe(true);
		}
	});
});
