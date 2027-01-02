import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGovernanceCommand } from "../commands/governance.ts";
import { runStartCommand } from "../commands/workbench.ts";
import {
	formatSessionPendingSpecWarning,
	getSessionPendingSpecNotice,
} from "../services/governance/pending-specs.ts";
import { writePendingSpecIndex } from "../services/governance/pending-specs.ts";
import { resolveProjectPaths } from "../services/project/paths.ts";
import { newWorkstream } from "../services/workbench/lifecycle.ts";

function mkRoot(name: string): string {
	return mkdtempSync(join(tmpdir(), `first-minute-${name}-`));
}

function ledgerEvents(root: string): string[] {
	const paths = resolveProjectPaths(root);
	try {
		return readFileSync(join(paths.abs.dataDir, "events/events.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean);
	} catch {
		return [];
	}
}

test("start on an already-in-progress task of the same session is benign: rc 0, says already started, writes no event", async () => {
	const root = mkRoot("idempotent-start");
	const originalLog = console.log;
	const originalError = console.error;
	try {
		const created = newWorkstream(root, "idempotent start", {
			noSpecRequiredReason: "fixture",
		});
		const args = ["--session", created.session, "--task-id", "T-01"];
		console.log = () => {};
		console.error = () => {};
		expect(await runStartCommand(args, root)).toBe(0);
		const before = ledgerEvents(root).length;
		const output: string[] = [];
		console.log = (...values: unknown[]) => output.push(values.join(" "));
		const rc = await runStartCommand(args, root);
		expect(rc).toBe(0);
		expect(output.join("\n")).toContain("already started");
		expect(ledgerEvents(root).length).toBe(before);
	} finally {
		console.log = originalLog;
		console.error = originalError;
		rmSync(root, { recursive: true, force: true });
	}
});

function seedSessionTask(root: string, sessionId: string): void {
	const sessionDir = join(root, ".afol", "wb", sessionId);
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(sessionDir, `${sessionId}_task_01.md`),
		[
			"---",
			'governance_status: "pending_spec"',
			"pending_spec: true",
			'pending_spec_status: "open"',
			"---",
			"",
			"# Tasks",
			"",
			"| Task | State | Owner | Notes |",
			"|------|-------|-------|-------|",
			"| T-01 | pending | worker | fixture |",
			"",
		].join("\n"),
		"utf8",
	);
}

test("gov rs accepts -S as a short form of --session", () => {
	const root = mkRoot("rs-short-flag");
	try {
		seedSessionTask(root, "260101_1200_x");
		writePendingSpecIndex(root, {
			schema_version: 1,
			entries: [
				{
					session_id: "260101_1200_x",
					created_at: "2026-01-01T00:00:00.000Z",
					updated_at: "2026-01-01T00:00:00.000Z",
					status: "open",
					theme: "test",
					task_ids: ["T-01"],
					missing: ["parent_spec"],
					resolution_hint: "resolve",
				},
			],
		});
		const rc = runGovernanceCommand(
			"resolve-spec",
			["-S", "260101_1200_x", "--no-spec-required", "--reason", "fixture"],
			root,
			{ stdout: () => {}, stderr: () => {} },
		);
		expect(rc).toBe(0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pending_spec not-found hint is pasteable, no ellipsis", () => {
	const root = mkRoot("rs-hint");
	try {
		writePendingSpecIndex(root, {
			schema_version: 1,
			entries: [
				{
					session_id: "260101_1200_real",
					created_at: "2026-01-01T00:00:00.000Z",
					updated_at: "2026-01-01T00:00:00.000Z",
					status: "open",
					theme: "test",
					task_ids: ["T-01"],
					missing: ["parent_spec"],
					resolution_hint: "resolve",
				},
			],
		});
		const stderr: string[] = [];
		const rc = runGovernanceCommand(
			"resolve-spec",
			["-S", "260101_1200_wrong", "--no-spec-required", "--reason", "x"],
			root,
			{ stdout: () => {}, stderr: (m) => stderr.push(m) },
		);
		expect(rc).toBe(2);
		const hint = stderr.join("\n");
		expect(hint).toContain("pending_spec entry not found");
		expect(hint).toContain("260101_1200_real");
		expect(hint).not.toContain("...");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pending_spec question prints in full once per session, then as one short line", () => {
	const root = mkRoot("spec-once");
	try {
		const created = newWorkstream(root, "spec once", {});
		const notice = getSessionPendingSpecNotice(root, created.session);
		expect(notice).not.toBeNull();
		if (!notice) return;
		const first = formatSessionPendingSpecWarning(notice, {
			root,
			session: created.session,
		});
		expect(first.some((line) => line.startsWith("question: "))).toBe(true);
		expect(first.length).toBeGreaterThan(1);
		const second = formatSessionPendingSpecWarning(notice, {
			root,
			session: created.session,
		});
		expect(second.length).toBe(1);
		expect(second[0]).not.toContain("question: ");
		expect(second[0]).toContain("pending_spec");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
