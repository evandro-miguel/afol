import type { Database } from "bun:sqlite";
import { existsSync, opendirSync } from "node:fs";
import { basename } from "node:path";
import {
	enumerateOwnerDirectory,
	OWNER_ID_RE,
	readArtifactPage,
	recordsDirectory,
	resolveRecordDirectory,
} from "../artifacts/inventory";
import type { ArtifactSaveReceipt } from "../artifacts/types";
import { openDb, openProjectionWriter, openReadOnlyDb } from "./db";

function enabled(db: Database) {
	return Boolean(
		db
			.query(
				"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='record_search'",
			)
			.get(),
	);
}

export function recordReadLimit(name: string) {
	return name === "work-item.md" ? 512 * 1024 : 16 * 1024;
}

export function readRecordText(root: string, dir: string, name: string) {
	const result = readArtifactPage({
		root,
		ownerDir: dir,
		relativePath: name,
		label: name,
		maxBytes: recordReadLimit(name),
	});
	if (!result.wholeSource || result.redactionStatus !== "complete") return null;
	const source =
		name === "work-item.md"
			? (result.page.content.split("\n<!-- afol-record-history-v1 -->\n")[0] ??
				"")
			: result.page.content;
	const end = source.startsWith("---\n") ? source.indexOf("\n---\n", 4) : -1;
	return {
		title:
			end < 0 ? "" : (source.slice(0, end).match(/^title: (.+)$/m)?.[1] ?? ""),
		body: (end < 0 ? source : source.slice(end + 5))
			.trim()
			.replace(/\s+/g, " "),
	};
}

function indexFile(
	db: Database,
	root: string,
	id: string,
	dir: string,
	file: string,
) {
	const text = readRecordText(root, dir, file);
	if (!text) return false;
	db.query(
		"INSERT OR REPLACE INTO record_search(owner, file, terms) VALUES(?,?,?)",
	).run(id, file, [id, file, text.title, text.body].join("\n").toLowerCase());
	return true;
}

/** The whole projection is replaced in one transaction. Readers see either generation. */
export function rebuildRecordSearch(root: string) {
	const records = recordsDirectory(root);
	const db = openDb(root);
	try {
		db.exec(
			"CREATE TABLE IF NOT EXISTS record_search(owner TEXT, file TEXT, terms TEXT NOT NULL, PRIMARY KEY(owner,file))",
		);
		return db
			.transaction(() => {
				db.exec("DELETE FROM record_search");
				let scanned = 0;
				let indexed = 0;
				let skipped = 0;
				let bytes = 0;
				if (!existsSync(records)) return { scanned, indexed, skipped };
				const entries = opendirSync(records);
				try {
					for (
						let entry = entries.readSync();
						entry;
						entry = entries.readSync()
					) {
						if (++scanned > 50_000)
							throw new Error("Record catalog rebuild exceeds 50000 owners");
						if (!entry.isDirectory() || !OWNER_ID_RE.test(entry.name)) {
							skipped++;
							continue;
						}
						const { recordDir } = resolveRecordDirectory(root, entry.name);
						const inventory = enumerateOwnerDirectory({
							dir: recordDir,
							maxEntries: 16,
						});
						skipped += inventory.unsupportedCount + Number(!inventory.complete);
						for (const file of inventory.files) {
							if (file.bytes > recordReadLimit(file.name)) {
								skipped++;
								continue;
							}
							bytes += file.bytes;
							if (bytes > 512 * 1024 * 1024)
								throw new Error("Record catalog rebuild exceeds 512 MiB");
							if (indexFile(db, root, entry.name, recordDir, file.name))
								indexed++;
							else skipped++;
						}
					}
				} finally {
					entries.closeSync();
				}
				return { scanned, indexed, skipped };
			})
			.immediate();
	} finally {
		db.close();
	}
}

/** A candidate list can omit direct external writes. Every returned hit is read from its source. */
export function indexedRecordOwners(
	root: string,
	query: string,
): string[] | null {
	const snapshot = openReadOnlyDb(root);
	if (!snapshot) return null;
	try {
		if (!enabled(snapshot.db)) return null;
		return snapshot.db
			.query<{ owner: string }, [string]>(
				"SELECT DISTINCT owner FROM record_search WHERE instr(terms,?) > 0 ORDER BY owner LIMIT 32",
			)
			.all(query)
			.map((row) => row.owner);
	} finally {
		snapshot.close();
	}
}

export function projectCapturedRecord(
	root: string,
	receipt: ArtifactSaveReceipt,
): ArtifactSaveReceipt {
	if (receipt.owner.kind !== "record" || receipt.request_state !== "committed")
		return receipt;
	const index = refreshRecordSearch(
		root,
		receipt.owner.id,
		basename(receipt.path),
	);
	return index ? { ...receipt, index } : receipt;
}

export function refreshRecordSearch(
	root: string,
	record: string,
	file: string,
): ArtifactSaveReceipt["index"] | null {
	try {
		const snapshot = openReadOnlyDb(root);
		if (!snapshot) return null;
		try {
			if (!enabled(snapshot.db)) return null;
		} finally {
			snapshot.close();
		}
		const db = openProjectionWriter(root);
		try {
			const { recordDir } = resolveRecordDirectory(root, record);
			const ok = indexFile(db, root, record, recordDir, file);
			return { status: ok ? "ok" : "pending" };
		} finally {
			db.close();
		}
	} catch {
		return {
			status: "pending",
			detail:
				"Primary artifact saved; retry recovery or rebuild the record index.",
		};
	}
}
