import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	changeRecordWork,
	showRecordWork,
} from "../services/artifacts/record-work";
import { saveArtifact } from "../services/artifacts/storage";
import { openDb } from "../services/state/db";
import { rebuildRecordSearch } from "../services/state/record-search";
import { findStandaloneRecords } from "../services/workbench/find-records";

test("a handoff keeps its original owner, gains a task, links to a subplan and survives index reconstruction", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-tracking-"));
	try {
		mkdirSync(join(root, ".afol"));
		const handoff = saveArtifact({
			root,
			kind: "handoff",
			text: "Rig render pending",
			record: "R-rig",
		});
		const before = readFileSync(join(root, handoff.path));
		const create = (id: string, kind: "task" | "plan", title: string) =>
			changeRecordWork(root, id, "new", { op: "create", kind, title });
		const rig = create("R-rig", "task", "Rig");
		const launch = create("R-launch", "plan", "Launch");
		const review = create("R-review", "plan", "Review");
		const linked = changeRecordWork(root, review.record, review.revision, {
			op: "link",
			relation: "parent",
			target: launch.record,
		});
		expect(linked.ready).toBe(true);
		expect(() =>
			changeRecordWork(root, launch.record, launch.revision, {
				op: "link",
				relation: "parent",
				target: review.record,
			}),
		).toThrow("cycle");
		const grouped = changeRecordWork(root, rig.record, rig.revision, {
			op: "link",
			relation: "parent",
			target: review.record,
		});
		expect(grouped.ready).toBe(true);
		const audio = create("R-audio", "task", "Audio mixing");
		const event = {
			op: "link",
			relation: "depends",
			target: audio.record,
		} as const;
		const waiting = changeRecordWork(root, rig.record, grouped.revision, event);
		expect(waiting.ready).toBe(false);
		expect(
			changeRecordWork(root, rig.record, grouped.revision, event).replayed,
		).toBe(true);
		expect(() =>
			changeRecordWork(root, rig.record, grouped.revision, {
				op: "resolve",
				reason: "old request",
			}),
		).toThrow("conflict");
		expect(() =>
			changeRecordWork(root, rig.record, waiting.revision, {
				op: "resolve",
				reason: "too soon",
			}),
		).toThrow("prerequisites");
		expect(() =>
			changeRecordWork(root, audio.record, audio.revision, {
				op: "link",
				relation: "depends",
				target: rig.record,
			}),
		).toThrow("cycle");
		const resolved = changeRecordWork(root, audio.record, audio.revision, {
			op: "resolve",
			reason: "Mix received",
		});
		expect(() =>
			changeRecordWork(root, audio.record, resolved.revision, {
				op: "link",
				relation: "depends",
				target: review.record,
			}),
		).toThrow("Reopen");
		expect(showRecordWork(root, rig.record).ready).toBe(true);
		rebuildRecordSearch(root);
		const unlinked = changeRecordWork(root, rig.record, waiting.revision, {
			op: "unlink",
			relation: "parent",
			target: review.record,
		});
		expect(unlinked.parent).toEqual([]);
		expect(unlinked.history_count).toBe(4);
		expect(
			findStandaloneRecords(root, "Audio mixing", true).matches,
		).toHaveLength(1);
		expect(readFileSync(join(root, handoff.path))).toEqual(before);
		expect(existsSync(join(root, ".afol/wb/.active_session"))).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("large work histories remain discoverable and identical retries repair the enabled projection", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-long-work-"));
	try {
		mkdirSync(join(root, ".afol"));
		let item = changeRecordWork(root, "R-library", "new", {
			op: "create",
			kind: "task",
			title: "Foley stems",
		});
		const reason = "Confirmed detail ".repeat(12);
		for (let i = 0; i < 60; i++)
			item = changeRecordWork(root, item.record, item.revision, {
				op: i % 2 === 0 ? "resolve" : "reopen",
				reason,
			});
		const prior = item;
		const change = { op: "resolve", reason } as const;
		item = changeRecordWork(root, item.record, item.revision, change);
		expect(
			readFileSync(join(root, ".afol/records/R-library/work-item.md")).length,
		).toBeGreaterThan(16384);
		expect(findStandaloneRecords(root, "foley stems").matches).toHaveLength(1);
		expect(rebuildRecordSearch(root).indexed).toBe(1);
		const db = openDb(root);
		try {
			db.exec("DELETE FROM record_search");
		} finally {
			db.close();
		}
		expect(
			changeRecordWork(root, item.record, prior.revision, change),
		).toMatchObject({ replayed: true, index: { status: "ok" } });
		expect(
			findStandaloneRecords(root, "foley stems", true).matches,
		).toHaveLength(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
