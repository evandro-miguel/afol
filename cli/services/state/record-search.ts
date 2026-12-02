import type { Database } from "bun:sqlite";
import { opendirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import {
	enumerateOwnerDirectory,
	MAX_OWNER_FILES,
	OWNER_ID_RE,
	readArtifactSafeSource,
	recordsDirectory,
	resolveOwnerArtifactFile,
	resolveRecordDirectory,
	sanitizeArtifactSource,
} from "../artifacts/inventory";
import { readRecordWorkSnapshot } from "../artifacts/record-work";
import type { ArtifactSaveReceipt } from "../artifacts/types";
import { SourceIntegrityError } from "../io/safe-source";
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

type WorkSnapshot = ReturnType<typeof readRecordWorkSnapshot>;
export type RecordScope = { owner?: string; session?: string };
export function readRecordText(
	root: string,
	dir: string,
	name: string,
	size: number,
	work: WorkSnapshot,
) {
	if (size > recordReadLimit(name)) return null;
	const isWorkItem = name === "work-item.md";
	if (isWorkItem && work?.bytes.length !== size) return null;
	const result =
		isWorkItem && work
			? {
					content: sanitizeArtifactSource(work.bytes),
					rawDigest: work.revision,
				}
			: readArtifactSafeSource({
					root,
					ownerDir: dir,
					relativePath: name,
					label: name,
					expectedBytes: size,
				});
	if (result.content === undefined) return null;
	const source = isWorkItem
		? (result.content.split("\n<!-- afol-record-history-v1 -->\n")[0] ?? "")
		: result.content;
	const end = source.startsWith("---\n") ? source.indexOf("\n---\n", 4) : -1;
	const header = end < 0 ? "" : source.slice(0, end);
	function field(key: string) {
		const raw = header.match(new RegExp(`^${key}: (.+)$`, "m"))?.[1];
		if (!raw) return "";
		try {
			const value: unknown = JSON.parse(raw);
			return typeof value === "string" ? value : "";
		} catch {
			return raw;
		}
	}
	const body = (end < 0 ? source : source.slice(end + 5))
		.trim()
		.replace(/\s+/g, " ");
	return {
		body,
		title:
			field("title") ||
			(name === "work-item.md" ? (source.match(/^# (.+)$/m)?.[1] ?? "") : ""),
		id: field("id"),
		kind:
			field("kind") ||
			(/(?:^|-)handoff\.md$/.test(name) ? "handoff" : "document"),
		created: field("created_at"),
		digest: result.rawDigest,
		path: relative(root, join(dir, name)),
	};
}
function indexFile(
	db: Database,
	root: string,
	id: string,
	dir: string,
	file: string,
	bytes: number,
	work: WorkSnapshot,
) {
	const text = readRecordText(root, dir, file, bytes, work);
	if (!text || (file === "work-item.md" && work?.revision !== text.digest))
		return false;
	const kind = file === "work-item.md" ? work?.kind : text.kind;
	db.query(`INSERT OR REPLACE INTO record_search(owner,file,terms,artifact_id,kind,state,subject,excerpt,path,digest,work_revision,updated_at)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
		id,
		file,
		[id, file, text.id, text.title, text.body].join("\n").toLowerCase(),
		text.id || id,
		kind ?? "document",
		work?.state ?? "context",
		text.title,
		text.body.slice(0, 320),
		text.path,
		text.digest,
		work?.revision ?? "",
		work?.updatedAt || text.created,
	);
	return true;
}
const orderBy = `CASE state WHEN 'open' THEN 0 WHEN 'context' THEN 1 ELSE 2 END,
	updated_at DESC,owner,(kind='handoff') DESC,file`;
const schema = `CREATE TABLE IF NOT EXISTS record_search(owner TEXT NOT NULL,file TEXT NOT NULL,terms TEXT NOT NULL,
	artifact_id TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,subject TEXT NOT NULL,excerpt TEXT NOT NULL,path TEXT NOT NULL,
	digest TEXT NOT NULL,work_revision TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(owner,file));
	CREATE TABLE IF NOT EXISTS record_search_sessions(session TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(session,owner));
	CREATE INDEX IF NOT EXISTS record_search_rank ON record_search(${orderBy})`;
function currentSchema(db: Database) {
	return Boolean(
		db
			.query(
				"SELECT 1 FROM pragma_table_info('record_search') WHERE name='work_revision'",
			)
			.get(),
	);
}
function updateScopes(db: Database, owner: string, work: WorkSnapshot) {
	db.query("DELETE FROM record_search_sessions WHERE owner=?").run(owner);
	for (const session of work?.sessions ?? [])
		db.query("INSERT INTO record_search_sessions VALUES(?,?)").run(
			session,
			owner,
		);
}
function openRecordsDirectory(path: string) {
	try {
		return opendirSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function isOwnerDivergence(error: unknown): boolean {
	if (error instanceof SourceIntegrityError) return true;
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

type RebuildBudget = { bytes: number };

/**
 * Re-index one owner from primary files. Files a truncated inventory did not
 * reach keep their rows when the previously indexed file still verifies, so a
 * rebuild never loses what an incremental save indexed.
 */
function rebuildOwner(
	db: Database,
	root: string,
	owner: string,
	budget: RebuildBudget,
): { indexed: number; skipped: number } {
	const { recordDir } = resolveRecordDirectory(root, owner);
	const work = readRecordWorkSnapshot(root, owner);
	const previous = db
		.query<{ file: string }, [string]>(
			"SELECT file FROM record_search WHERE owner=?",
		)
		.all(owner)
		.map((row) => row.file);
	db.query("DELETE FROM record_search WHERE owner=?").run(owner);
	updateScopes(db, owner, work);
	const inventory = enumerateOwnerDirectory({
		dir: recordDir,
		maxEntries: MAX_OWNER_FILES,
	});
	let indexed = 0;
	let skipped = inventory.unsupportedCount + Number(!inventory.complete);
	const files: { name: string; bytes: number }[] = [...inventory.files];
	const listed = new Set(files.map((file) => file.name));
	for (const name of previous) {
		if (listed.has(name)) continue;
		const target =
			name === "work-item.md" && work
				? { name, bytes: work.bytes.length }
				: resolveOwnerArtifactFile({ dir: recordDir, relativePath: name });
		if (target) {
			files.push(target);
			listed.add(name);
		}
	}
	for (const file of files) {
		if (file.bytes > recordReadLimit(file.name)) {
			skipped++;
			continue;
		}
		budget.bytes += file.bytes;
		if (budget.bytes > 512 * 1024 * 1024)
			throw new Error("Record catalog rebuild exceeds 512 MiB");
		if (indexFile(db, root, owner, recordDir, file.name, file.bytes, work))
			indexed++;
		else skipped++;
	}
	return { indexed, skipped };
}

/**
 * The projection is rebuilt in one transaction; readers see either generation.
 * Each owner is re-indexed inside its own savepoint: a locally diverged owner
 * is counted as skipped and keeps its previous rows. Operational failures,
 * global bounds and owner identity conflicts abort the rebuild.
 */
export function rebuildRecordSearch(root: string) {
	const records = recordsDirectory(root);
	const db = openDb(root);
	try {
		// Announce the first build before obtaining the long rebuild lock. A racing
		// capture can then report a pending projection while its source stays durable.
		if (!enabled(db)) db.exec(schema);
		return db
			.transaction(() => {
				if (!currentSchema(db)) db.exec("DROP TABLE IF EXISTS record_search");
				db.exec(schema);
				let scanned = 0;
				let indexed = 0;
				let skipped = 0;
				const budget: RebuildBudget = { bytes: 0 };
				const present = new Set<string>();
				const entries = openRecordsDirectory(records);
				if (entries) {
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
							present.add(entry.name);
							// An owner ID reused by a session is a catalog identity conflict,
							// not owner-local damage: it aborts the rebuild unchanged.
							resolveRecordDirectory(root, entry.name);
							try {
								const owner = db.transaction(() =>
									rebuildOwner(db, root, entry.name, budget),
								)();
								indexed += owner.indexed;
								skipped += owner.skipped;
							} catch (error) {
								if (!isOwnerDivergence(error)) throw error;
								skipped++;
							}
						}
					} finally {
						entries.closeSync();
					}
				}
				// Owners no longer present on disk leave the projection.
				for (const table of ["record_search", "record_search_sessions"]) {
					for (const { owner } of db
						.query<{ owner: string }, []>(`SELECT DISTINCT owner FROM ${table}`)
						.all())
						if (!present.has(owner))
							db.query(`DELETE FROM ${table} WHERE owner=?`).run(owner);
				}
				return { scanned, indexed, skipped };
			})
			.immediate();
	} finally {
		db.close();
	}
}

/** A candidate list can omit direct external writes. Every returned hit is read from its source. */
export function indexedRecords(
	root: string,
	query: string,
	scope: RecordScope,
	preview: boolean,
) {
	const snapshot = openReadOnlyDb(root);
	if (!snapshot) return null;
	try {
		if (!currentSchema(snapshot.db)) return null;
		const clauses = [];
		const args = [];
		if (query) {
			clauses.push("instr(terms,?) > 0");
			args.push(query);
		}
		if (scope.owner) {
			clauses.push("owner=?");
			args.push(scope.owner);
		}
		if (scope.session) {
			clauses.push(
				"owner IN (SELECT owner FROM record_search_sessions WHERE session=?)",
			);
			args.push(scope.session);
		}
		if (preview)
			clauses.push(
				"state!='resolved' AND (kind='handoff' OR file='work-item.md')",
			);
		const candidates = `SELECT owner,file,digest,work_revision,state,updated_at,kind
			FROM record_search WHERE ${clauses.join(" AND ")}`;
		// A single owner with many handoffs cannot consume the entire menu.
		const source = preview
			? `SELECT * FROM (SELECT *, ROW_NUMBER() OVER
			(PARTITION BY owner ORDER BY ${orderBy}) AS position FROM (${candidates})) WHERE position=1`
			: candidates;
		return snapshot.db
			.query<
				{ owner: string; file: string; digest: string; work_revision: string },
				string[]
			>(
				`SELECT owner,file,digest,work_revision FROM (${source}) ORDER BY ${orderBy} LIMIT 32`,
			)
			.all(...args);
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
			const ok = db
				.transaction(() => {
					if (!currentSchema(db)) return false;
					const work = readRecordWorkSnapshot(root, record);
					const target = resolveOwnerArtifactFile({
						dir: recordDir,
						relativePath: file,
					});
					if (
						!target ||
						!indexFile(db, root, record, recordDir, file, target.bytes, work)
					)
						return false;
					updateScopes(db, record, work);
					// The canonical work item governs every artifact owned by this record.
					if (work)
						db.query(
							"UPDATE record_search SET state=?,work_revision=?,updated_at=? WHERE owner=?",
						).run(work.state, work.revision, work.updatedAt, record);
					return true;
				})
				.immediate();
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
