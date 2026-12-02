import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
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

test("plan steps, renames and multiple execution sessions preserve revisions and session boards", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-execution-links-"));
	try {
		for (const session of ["first-session", "second-session"]) {
			const dir = join(root, ".afol/wb", session);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, session + "_task_01.md"), "original board");
		}
		const plan = changeRecordWork(root, "R-trailer", "new", {
			op: "create",
			kind: "plan",
			title: "Trailer",
			steps: ["Lighting", "Audio"],
		});
		const rename = changeRecordWork(root, plan.record, plan.revision, {
			op: "rename",
			title: "Launch trailer",
		});
		expect(rename.steps).toEqual(["Lighting", "Audio"]);
		expect(() =>
			changeRecordWork(root, plan.record, plan.revision, {
				op: "rename",
				title: "Stale update",
			}),
		).toThrow("conflict");
		const first = changeRecordWork(root, plan.record, rename.revision, {
			op: "attach",
			session: "first-session",
		});
		const second = changeRecordWork(root, plan.record, first.revision, {
			op: "attach",
			session: "second-session",
		});
		expect(second.execution_sessions).toEqual([
			"first-session",
			"second-session",
		]);
		expect(() =>
			changeRecordWork(root, plan.record, second.revision, {
				op: "attach",
				session: "missing",
			}),
		).toThrow("unknown session");
		const last = changeRecordWork(root, plan.record, second.revision, {
			op: "detach",
			session: "first-session",
		});
		expect(last).toMatchObject({
			execution_sessions: ["second-session"],
			history_count: 5,
			state: "open",
			title: "Launch trailer",
		});
		for (const session of ["first-session", "second-session"])
			expect(
				readFileSync(
					join(root, ".afol/wb", session, session + "_task_01.md"),
					"utf8",
				),
			).toBe("original board");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an interrupted work-item publish stays readable and an exact retry settles it", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-work-crash-"));
	try {
		mkdirSync(join(root, ".afol"));
		const create = () =>
			changeRecordWork(root, "R-crash", "new", {
				op: "create",
				kind: "task",
				title: "Crashed",
			});
		const created = create();
		changeRecordWork(root, "R-ok", "new", {
			op: "create",
			kind: "task",
			title: "Healthy",
		});
		const dir = join(root, ".afol/records/R-crash");
		expect(rebuildRecordSearch(root).indexed).toBe(2);
		// Process death between publish's link and its temp cleanup.
		linkSync(join(dir, "work-item.md"), join(dir, ".work-item.md.tmp"));
		expect(showRecordWork(root, "R-crash")).toMatchObject({
			title: "Crashed",
			revision: created.revision,
		});
		for (const indexed of [false, true]) {
			expect(findStandaloneRecords(root, "Crashed", indexed).matches).toEqual([
				expect.objectContaining({
					record: "R-crash",
					digest: created.revision,
				}),
			]);
		}
		expect(rebuildRecordSearch(root).indexed).toBe(2);
		expect(findStandaloneRecords(root, "Crashed", true).matches).toHaveLength(
			1,
		);
		expect(create()).toMatchObject({ replayed: true });
		expect(existsSync(join(dir, ".work-item.md.tmp"))).toBe(false);
		expect(fs.statSync(join(dir, "work-item.md")).nlink).toBe(1);

		// An unrelated hard link is not a publication pair.
		linkSync(join(dir, "work-item.md"), join(dir, ".unrelated.tmp"));
		writeFileSync(join(dir, ".work-item.md.tmp"), "not the same inode");
		expect(() => showRecordWork(root, "R-crash")).toThrow(/unexpected links/);
		for (const indexed of [false, true])
			expect(findStandaloneRecords(root, "Crashed", indexed).matches).toEqual(
				[],
			);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.each(["sqlite", "EACCES", "EIO"] as const)(
	"a rebuild aborts and preserves its prior projection on %s failure",
	(fault) => {
		const root = mkdtempSync(join(tmpdir(), "afol-rebuild-fault-"));
		try {
			mkdirSync(join(root, ".afol"));
			for (const record of ["R-stale", "R-fault"])
				changeRecordWork(root, record, "new", {
					op: "create",
					kind: "task",
					title: record,
				});
			expect(rebuildRecordSearch(root).indexed).toBe(2);
			rmSync(join(root, ".afol/records/R-stale"), { recursive: true });
			const db = openDb(root);
			try {
				if (fault === "sqlite")
					db.exec(`CREATE TRIGGER reject_record_rebuild BEFORE INSERT ON record_search
						BEGIN SELECT RAISE(ABORT, 'injected sqlite fault'); END`);
				const original = fs.openSync;
				const open = spyOn(fs, "openSync").mockImplementation(
					(path, flags, mode) => {
						if (
							fault !== "sqlite" &&
							typeof path === "string" &&
							path.startsWith("/proc/self/fd/") &&
							path.endsWith("/work-item.md")
						)
							throw Object.assign(new Error(`injected ${fault}`), {
								code: fault,
							});
						return original(path, flags, mode);
					},
				);
				try {
					expect(() => rebuildRecordSearch(root)).toThrow(
						fault === "sqlite" ? "injected sqlite fault" : `injected ${fault}`,
					);
				} finally {
					open.mockRestore();
				}
				expect(
					db.query("SELECT owner FROM record_search ORDER BY owner").all(),
				).toEqual([{ owner: "R-fault" }, { owner: "R-stale" }]);
			} finally {
				db.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("rebuild skips a diverged owner and preserves its previous rows", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-rebuild-diverged-"));
	try {
		mkdirSync(join(root, ".afol"));
		for (const record of ["R-bad", "R-good"])
			changeRecordWork(root, record, "new", {
				op: "create",
				kind: "task",
				title: record,
			});
		expect(rebuildRecordSearch(root).indexed).toBe(2);
		writeFileSync(join(root, ".afol/records/R-bad/work-item.md"), "unmanaged");
		expect(rebuildRecordSearch(root)).toMatchObject({ indexed: 1, skipped: 1 });
		const db = openDb(root);
		try {
			expect(
				db.query("SELECT owner FROM record_search ORDER BY owner").all(),
			).toEqual([{ owner: "R-bad" }, { owner: "R-good" }]);
		} finally {
			db.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a failed work-item write leaves no temp and an explicit-ID retry succeeds", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-work-enospc-"));
	try {
		mkdirSync(join(root, ".afol"));
		const create = () =>
			changeRecordWork(root, "R-full", "new", {
				op: "create",
				kind: "task",
				title: "Full disk",
			});
		const original = fs.fsyncSync;
		const spy = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
			if (fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith(".work-item.md.tmp"))
				throw Object.assign(new Error("controlled ENOSPC"), {
					code: "ENOSPC",
				});
			return original(fd);
		});
		try {
			expect(create).toThrow("controlled ENOSPC");
		} finally {
			spy.mockRestore();
		}
		const dir = join(root, ".afol/records/R-full");
		expect(fs.readdirSync(dir)).toEqual([]);
		expect(create()).toMatchObject({ title: "Full disk", replayed: false });
		// A partial temp left by process death is discarded under the lock.
		const killed = join(root, ".afol/records/R-killed");
		mkdirSync(killed);
		writeFileSync(join(killed, ".work-item.md.tmp"), "# partial");
		expect(
			changeRecordWork(root, "R-killed", "new", {
				op: "create",
				kind: "task",
				title: "Killed",
			}),
		).toMatchObject({ title: "Killed" });
		expect(fs.readdirSync(killed)).toEqual(["work-item.md"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
