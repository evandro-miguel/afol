import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverArtifact, saveArtifact } from "../services/artifacts/storage";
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
