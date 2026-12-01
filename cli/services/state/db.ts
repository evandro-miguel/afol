import { Database } from "bun:sqlite";
import {
	constants,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveProjectPaths } from "../project/paths";
import { resolveProjectWritePath } from "../project/root";

export type StoredSourceFile = {
	path: string;
	kind: "plan" | "task" | "log" | "evidence";
	source_hash: string;
};

export type StoredSessionRow = {
	session_id: string;
	hydrated_at: string;
	source_algorithm: string;
	source_hash: string;
	session_path: string;
};

export type StoredTaskRow = {
	session_id: string;
	task_id: string;
	state: string;
	owner: string;
	notes: string;
};

export type StoredEvidenceRow = {
	session_id: string;
	evidence_id: string;
	task_id: string;
	created_at: string;
	command: string;
	result: string;
	exit_code: number | null;
	artifact: string | null;
	note: string | null;
	raw_json: string;
};

function ensureSchema(db: Database): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS sessions (
			session_id TEXT PRIMARY KEY,
			hydrated_at TEXT NOT NULL,
			source_algorithm TEXT NOT NULL,
			source_hash TEXT NOT NULL,
			session_path TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS session_projection_versions (session_id TEXT PRIMARY KEY, version INTEGER NOT NULL);

		CREATE TABLE IF NOT EXISTS source_files (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT NOT NULL,
			path TEXT NOT NULL,
			kind TEXT NOT NULL,
			source_hash TEXT NOT NULL,
			UNIQUE(session_id, path)
		);

		CREATE TABLE IF NOT EXISTS tasks (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT NOT NULL,
			task_id TEXT NOT NULL,
			state TEXT NOT NULL,
			owner TEXT NOT NULL,
			notes TEXT NOT NULL,
			UNIQUE(session_id, task_id)
		);

		CREATE TABLE IF NOT EXISTS evidence (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_id TEXT NOT NULL,
			evidence_id TEXT NOT NULL,
			task_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			command TEXT NOT NULL,
			result TEXT NOT NULL,
			exit_code INTEGER,
			artifact TEXT,
			note TEXT,
			raw_json TEXT NOT NULL,
			UNIQUE(session_id, evidence_id)
		);
	`);
}

function ensureFtsSchema(db: Database): void {
	try {
		db.exec(`
			CREATE VIRTUAL TABLE IF NOT EXISTS state_fts USING fts5(kind, ref, content);
		`);
	} catch (error) {
		const message = (error as Error).message.toLowerCase();
		if (
			message.includes("fts5") ||
			message.includes("no such module") ||
			message.includes("virtual table")
		) {
			return;
		}
		throw error;
	}
}

function stateDatabasePath(root: string): string {
	const projectPaths = resolveProjectPaths(root);
	const resolved = resolveProjectWritePath(root, projectPaths.stateDb);
	if (!resolved.ok) {
		throw new Error(resolved.error);
	}
	return resolved.value.path;
}

function sourceVersion(path: string): string | null {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!stat) return null;
	if (!stat.isFile()) throw new Error(`Expected regular SQLite file: ${path}`);
	return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

export function openReadOnlyDb(
	root: string,
): { db: Database; close(): void } | null {
	const path = stateDatabasePath(root);
	if (!existsSync(path)) return null;
	// Even SQLITE_OPEN_READONLY can create WAL/SHM files beside the database.
	// Copy a consistent database and its committed WAL to private scratch.
	const directory = mkdtempSync(join(tmpdir(), "afol-state-read-"));
	const copy = join(directory, "afol.db");
	const suffixes = ["", "-wal", "-journal"];
	try {
		let stable = false;
		for (let attempt = 0; attempt < 3 && !stable; attempt++) {
			const versions = suffixes.map((suffix) => sourceVersion(path + suffix));
			try {
				for (const [index, suffix] of suffixes.entries()) {
					if (versions[index] !== null) {
						copyFileSync(
							path + suffix,
							copy + suffix,
							constants.COPYFILE_FICLONE,
						);
					} else {
						rmSync(copy + suffix, { force: true });
					}
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			stable = suffixes.every(
				(suffix, index) => sourceVersion(path + suffix) === versions[index],
			);
		}
		if (!stable)
			throw new Error(
				"State database changed while opening a read-only snapshot; retry.",
			);
		const db = new Database(copy, { readonly: true });
		return {
			db,
			close() {
				try {
					db.close();
				} finally {
					rmSync(directory, { recursive: true, force: true });
				}
			},
		};
	} catch (error) {
		rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}

/** Best-effort projection updates must never wait behind a long rebuild. */
export function openProjectionWriter(root: string): Database {
	const path = stateDatabasePath(root);
	if (!sourceVersion(path)) throw new Error("State database is missing.");
	const db = new Database(path, { readwrite: true, create: false });
	try {
		db.exec("PRAGMA busy_timeout=40;");
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

export function openDb(root: string): Database {
	const stateDbPath = stateDatabasePath(root);
	mkdirSync(dirname(stateDbPath), { recursive: true });
	const db = new Database(stateDbPath);
	db.exec("PRAGMA journal_mode=WAL;");
	db.exec("PRAGMA busy_timeout=5000;");
	db.exec("PRAGMA foreign_keys = ON;");
	ensureSchema(db);
	ensureFtsSchema(db);
	return db;
}

export function closeDb(db: Database): void {
	db.close();
}
