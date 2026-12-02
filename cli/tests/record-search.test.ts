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
import { changeRecordWork } from "../services/artifacts/record-work";
import { recoverArtifact, saveArtifact } from "../services/artifacts/storage";
import { openDb, openReadOnlyDb } from "../services/state/db";
import { rebuildRecordSearch } from "../services/state/record-search";
import { findStandaloneRecords } from "../services/workbench/find-records";

test("indexed resumption verifies primary bytes, captures incremental saves and reconciles external records", () => {
	const root = mkdtempSync(join(tmpdir(), "record-index-"));
	try {
		mkdirSync(join(root, ".afol"));
		writeFileSync(
			join(root, ".afol/config.json"),
			JSON.stringify({ schema_version: 1, project: { name: "media" } }),
		);
		expect(() => findStandaloneRecords(root, "audio", true)).toThrow(
			"unavailable",
		);
		const input = {
			root,
			kind: "handoff",
			text: "Audio loudness check pending",
			record: "R-audio",
			requestId: "a",
		} as const;
		const saved = saveArtifact(input);
		expect(rebuildRecordSearch(root)).toEqual({
			scanned: 1,
			indexed: 1,
			skipped: 0,
		});
		expect(findStandaloneRecords(root, "audio", true).matches).toEqual(
			findStandaloneRecords(root, "audio").matches,
		);
		expect(
			saveArtifact({
				...input,
				record: "R-rig",
				text: "Rig waits on visual approval",
				requestId: "b",
			}).index.status,
		).toBe("ok");
		expect(recoverArtifact(root, "b").index.status).toBe("ok");
		expect(findStandaloneRecords(root, "visual", true).matches).toHaveLength(1);
		writeFileSync(join(root, saved.path), "Changed outside the CLI");
		expect(findStandaloneRecords(root, "loudness", true)).toMatchObject({
			coverage: "partial",
			matches: [],
		});
		const dir = join(root, ".afol/records/R-external");
		mkdirSync(dir);
		writeFileSync(join(dir, "note.md"), "New matte review");
		expect(findStandaloneRecords(root, "matte", true)).toMatchObject({
			coverage: "partial",
			matches: [],
		});
		expect(rebuildRecordSearch(root).indexed).toBe(3);
		expect(findStandaloneRecords(root, "matte", true).matches).toHaveLength(1);
		const conflict = join(root, ".afol/wb/R-rig");
		mkdirSync(conflict, { recursive: true });
		expect(() => rebuildRecordSearch(root)).toThrow();
		rmSync(conflict, { recursive: true });
		expect(findStandaloneRecords(root, "matte", true).matches).toHaveLength(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("search ranks open owners before the limit and excludes changed sources", () => {
	const root = mkdtempSync(join(tmpdir(), "record-rank-"));
	try {
		mkdirSync(join(root, ".afol"));
		for (let i = 0; i < 34; i++) {
			const item = changeRecordWork(
				root,
				`R-${String(i).padStart(2, "0")}`,
				"new",
				{ op: "create", kind: "task", title: "Windows archive" },
			);
			changeRecordWork(root, item.record, item.revision, {
				op: "resolve",
				reason: "checked",
			});
		}
		const item = changeRecordWork(root, "R-z", "new", {
			op: "create",
			kind: "task",
			title: "Windows audio",
		});
		rebuildRecordSearch(root);
		expect(
			findStandaloneRecords(root, "windows", true).matches[0],
		).toMatchObject({ record: item.record, state: "open" });
		const dir = join(root, ".afol/records/R-z");
		writeFileSync(join(dir, "work-item.md"), "# Windows external edit");
		expect(
			findStandaloneRecords(root, "windows", true).matches.some(
				(hit) => hit.record === item.record,
			),
		).toBe(false);
	} finally {
		rmSync(root, { recursive: true });
	}
});

test("legacy catalog migrates atomically; scoped reads verify source and durable links on incremental changes", () => {
	const root = mkdtempSync(join(tmpdir(), "record-scopes-"));
	try {
		const session = "rig-work";
		const directory = join(root, ".afol/wb", session);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, `${session}_task_01.md`), "original");
		const db = openDb(root);
		db.exec(
			"CREATE TABLE record_search(owner TEXT,file TEXT,terms TEXT NOT NULL,PRIMARY KEY(owner,file))",
		);
		db.close();
		const scope = { session };
		const capture = saveArtifact({
			root,
			record: "R-bound",
			kind: "handoff",
			text: "Windows rig skinning: inspect frame 7",
		});
		const work = changeRecordWork(root, "R-bound", "new", {
			op: "create",
			kind: "task",
			title: "Rig",
		});
		for (let i = 0; i < 34; i++)
			saveArtifact({
				root,
				record: `R-decoy-${i}`,
				kind: "handoff",
				text: "Windows UI contrast",
			});
		rebuildRecordSearch(root);
		expect(findStandaloneRecords(root, "Windows", true, scope).matches).toEqual(
			[],
		);
		const linked = changeRecordWork(root, "R-bound", work.revision, {
			op: "attach",
			session,
		});
		expect(linked.index.status).toBe("ok");
		const hits = findStandaloneRecords(root, "Windows", true, scope).matches;
		expect(hits).toMatchObject([
			{
				record: "R-bound",
				id: capture.artifact_id,
				kind: "handoff",
				state: "open",
				sessions: [session],
				digest: capture.content_digest,
				path: capture.path,
			},
		]);
		const snapshot = openReadOnlyDb(root);
		try {
			expect(
				snapshot?.db
					.query(
						"SELECT DISTINCT owner FROM record_search WHERE instr(terms,?) > 0 ORDER BY owner LIMIT 32",
					)
					.all("skinning"),
			).toEqual([{ owner: "R-bound" }]);
		} finally {
			snapshot?.close();
		}
		const file = join(root, capture.path);
		writeFileSync(
			file,
			readFileSync(file, "utf8").replace("frame 7", "frame 8"),
		);
		expect(findStandaloneRecords(root, "Windows", true, scope)).toMatchObject({
			outcome: "insufficient_coverage",
			matches: [],
		});
		rebuildRecordSearch(root);
		expect(
			findStandaloneRecords(root, "frame 8", true, scope).matches,
		).toHaveLength(1);
		changeRecordWork(root, "R-bound", linked.revision, {
			op: "detach",
			session,
		});
		expect(findStandaloneRecords(root, "Windows", true, scope).matches).toEqual(
			[],
		);
	} finally {
		rmSync(root, { recursive: true });
	}
});

test("rebuild skips a diverged owner, keeps its rows and indexes every other owner", () => {
	const root = mkdtempSync(join(tmpdir(), "record-skip-"));
	try {
		mkdirSync(join(root, ".afol"));
		saveArtifact({
			root,
			kind: "handoff",
			text: "Healthy handoff",
			record: "R-good",
		});
		changeRecordWork(root, "R-edit", "new", {
			op: "create",
			kind: "task",
			title: "Typo titel",
		});
		expect(rebuildRecordSearch(root)).toMatchObject({ indexed: 2, skipped: 0 });
		const path = join(root, ".afol/records/R-edit/work-item.md");
		writeFileSync(
			path,
			readFileSync(path, "utf8").replace("# Typo titel", "# Typo title"),
		);
		saveArtifact({
			root,
			kind: "handoff",
			text: "Later handoff",
			record: "R-later",
		});
		expect(rebuildRecordSearch(root)).toEqual({
			scanned: 3,
			indexed: 2,
			skipped: 1,
		});
		expect(findStandaloneRecords(root, "later", true).matches).toHaveLength(1);
		const snapshot = openReadOnlyDb(root);
		try {
			expect(
				snapshot?.db
					.query("SELECT owner FROM record_search WHERE owner='R-edit'")
					.all(),
			).toEqual([{ owner: "R-edit" }]);
		} finally {
			snapshot?.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("rebuild keeps every incrementally indexed file of an owner with many files", () => {
	const root = mkdtempSync(join(tmpdir(), "record-wide-"));
	try {
		mkdirSync(join(root, ".afol"));
		saveArtifact({ root, kind: "handoff", text: "seed", record: "R-wide" });
		rebuildRecordSearch(root);
		for (let i = 0; i < 20; i++)
			saveArtifact({
				root,
				kind: "handoff",
				text: `wide note unique${i}`,
				record: "R-wide",
			});
		const missing = () =>
			Array.from({ length: 20 }, (_, i) => `unique${i}`).filter(
				(subject) => !findStandaloneRecords(root, subject, true).matches.length,
			);
		expect(missing()).toEqual([]);
		expect(rebuildRecordSearch(root)).toEqual({
			scanned: 1,
			indexed: 21,
			skipped: 0,
		});
		expect(missing()).toEqual([]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
