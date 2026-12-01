import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
} from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { computeSourceHash, type SourceHash } from "../../core/source-hash";
import { assertSafeSourceFile } from "../io/safe-source";
import { withSessionLock } from "../io/session-lock";
import { parseCanonicalStateBoardTasks } from "../local-state/workbench-index";
import { resolveProjectPaths } from "../project/paths";
import {
	closeDb,
	openDb,
	openReadOnlyDb,
	type StoredSessionRow,
	type StoredSourceFile,
	type StoredTaskRow,
} from "./db";

const SESSION_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const STATE_READ_BUFFER_BYTES = 64 * 1024;
const MAX_STATE_SOURCE_LINE_CHARS = 1_000_000;

type StateSourceKind = "plan" | "task" | "log" | "evidence";

export type StateSourceFile = {
	path: string;
	kind: StateSourceKind;
	hash: SourceHash;
};

export type SessionStateSummary = {
	planFiles: number;
	taskFiles: number;
	logFiles: number;
	evidenceEntries: number;
	taskRows: number;
	openTasks: number;
	doneTasks: number;
	activeSession: string | null;
};

export type SessionStateSnapshot = {
	kind: "afol_session_state_v1";
	sessionId: string;
	sessionPath: string;
	hydratedAt: string;
	sourceFiles: StateSourceFile[];
	summary: SessionStateSummary;
};

export type SessionStateMismatch = {
	path: string;
	stored: string;
	current: string;
};

export type SessionStateValidation = {
	ok: boolean;
	sessionId: string;
	sessionPath: string;
	message: string;
	hydratedAt: string | null;
	mismatches: SessionStateMismatch[];
	storedSourceCount: number;
	currentSourceCount: number;
};

function assertSessionId(sessionId: string): string {
	const normalized = sessionId.trim();
	if (
		!SESSION_NAME_RE.test(normalized) ||
		normalized.includes("..") ||
		normalized.length === 0
	) {
		throw new Error(`Invalid session identifier: ${sessionId}`);
	}
	return normalized;
}

function sessionDir(root: string, sessionId: string): string {
	const wb = resolveProjectPaths(root).abs.wbDir;
	const id = assertSessionId(sessionId);
	const live = join(wb, id);
	const archived = join(wb, "_archive", id);
	const present = [live, archived].filter((path) =>
		lstatSync(path, { throwIfNoEntry: false }),
	);
	if (present.length > 1)
		throw new Error(`Conflicting archived and live session: ${id}`);
	const path = present[0] ?? live;
	if (
		present.length &&
		(!lstatSync(path).isDirectory() || realpathSync(path) !== path)
	)
		throw new Error(`Unsafe session folder: ${id}`);
	return path;
}

function activeSession(root: string): string | null {
	const path = resolveProjectPaths(root).abs.activeSessionFile;
	if (!existsSync(path)) {
		return null;
	}
	const value = readFileSync(path, "utf8").trim();
	return value.length > 0 ? value : null;
}

function readText(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function computeFileSourceHash(path: string): SourceHash {
	const hash = createHash("sha256");
	const decoder = new StringDecoder("utf8");
	const buffer = Buffer.allocUnsafe(STATE_READ_BUFFER_BYTES);
	const fd = openSync(path, "r");
	try {
		for (;;) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			hash.update(decoder.write(buffer.subarray(0, bytesRead)), "utf8");
		}
		hash.update(decoder.end(), "utf8");
		return { algorithm: "sha256", hash: hash.digest("hex") };
	} finally {
		closeSync(fd);
	}
}

function* readTextLines(
	path: string,
): Generator<{ line: string; lineNumber: number }> {
	const decoder = new StringDecoder("utf8");
	const buffer = Buffer.allocUnsafe(STATE_READ_BUFFER_BYTES);
	const fd = openSync(path, "r");
	let pending = "";
	let lineNumber = 0;
	try {
		for (;;) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;
			pending += decoder.write(buffer.subarray(0, bytesRead));
			let newline = pending.indexOf("\n");
			while (newline >= 0) {
				lineNumber += 1;
				const rawLine = pending.slice(0, newline);
				yield {
					line: rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine,
					lineNumber,
				};
				pending = pending.slice(newline + 1);
				newline = pending.indexOf("\n");
			}
			if (pending.length > MAX_STATE_SOURCE_LINE_CHARS) {
				throw new Error(
					`State source line exceeds ${MAX_STATE_SOURCE_LINE_CHARS} characters at ${path}:${lineNumber + 1}`,
				);
			}
		}
		pending += decoder.end();
		if (pending.length > MAX_STATE_SOURCE_LINE_CHARS) {
			throw new Error(
				`State source line exceeds ${MAX_STATE_SOURCE_LINE_CHARS} characters at ${path}:${lineNumber + 1}`,
			);
		}
		if (pending.length > 0) {
			yield { line: pending, lineNumber: lineNumber + 1 };
		}
	} finally {
		closeSync(fd);
	}
}

function classify(name: string): StateSourceKind | null {
	if (name === ".evidence.jsonl") return "evidence";
	if (name === "plan.md" || name.includes("_plan_")) return "plan";
	if (name === "task.md" || name.includes("_task_")) return "task";
	if (name === "log.md" || name.includes("_log_")) return "log";
	return null;
}

function sourceFilesForSession(
	root: string,
	sessionId: string,
): StateSourceFile[] {
	const base = sessionDir(root, sessionId);
	if (!existsSync(base)) {
		throw new Error(`Session folder not found: ${base}`);
	}
	const files: StateSourceFile[] = [];
	for (const entry of readdirSync(base, { withFileTypes: true })) {
		const kind = classify(entry.name);
		if (!kind) {
			continue;
		}
		const path = join(base, entry.name);
		assertSafeSourceFile(path, "session source", false);
		files.push({
			path: entry.name,
			kind,
			hash: computeFileSourceHash(path),
		});
	}
	return files.sort((a, b) => a.path.localeCompare(b.path));
}

const PROJECTION_VERSION = 2;

type SessionProjection = {
	version: number;
	snapshot: SessionStateSnapshot;
	tasks: StoredTaskRow[];
};

function summarizeTasks(tasks: StoredTaskRow[]) {
	return {
		taskRows: tasks.length,
		openTasks: tasks.filter(
			({ state }) =>
				state !== "done" && state !== "moved" && state !== "abandoned",
		).length,
		doneTasks: tasks.filter(({ state }) => state === "done").length,
	};
}

function countEvidenceEntries(path: string): number {
	if (!existsSync(path)) {
		return 0;
	}
	let count = 0;
	for (const { line } of readTextLines(path)) {
		if (line.trim()) count += 1;
	}
	return count;
}

function sourceHash(files: readonly StateSourceFile[]): SourceHash {
	return computeSourceHash(
		files.map((file) => `${file.path}\0${file.hash.hash}`).join("\n"),
	);
}

function buildSnapshotFromFiles(
	root: string,
	sessionId: string,
): SessionProjection {
	const normalizedSessionId = assertSessionId(sessionId);
	const base = sessionDir(root, normalizedSessionId);
	if (!existsSync(base)) {
		throw new Error(`Session folder not found: ${base}`);
	}
	const sourceFiles = sourceFilesForSession(root, normalizedSessionId);
	const taskFiles = sourceFiles.filter((file) => file.kind === "task");
	const planFiles = sourceFiles.filter((file) => file.kind === "plan");
	const logFiles = sourceFiles.filter((file) => file.kind === "log");
	const evidencePath = join(base, ".evidence.jsonl");
	const tasks: StoredTaskRow[] = [];
	const seen = new Map<string, string>();
	for (const file of taskFiles) {
		const path = join(base, file.path);
		const parsed = parseCanonicalStateBoardTasks(
			normalizedSessionId,
			path,
			readText(path),
		);
		for (const { task_id, state, owner, notes, line } of parsed.tasks) {
			const location = `${file.path}:${line}`;
			const previous = seen.get(task_id);
			if (previous) {
				throw new Error(
					`Duplicate task id ${task_id} in session ${normalizedSessionId}: ${previous} and ${location}`,
				);
			}
			seen.set(task_id, location);
			tasks.push({
				session_id: normalizedSessionId,
				task_id,
				state,
				owner,
				notes,
			});
		}
	}
	return {
		version: PROJECTION_VERSION,
		tasks,
		snapshot: {
			kind: "afol_session_state_v1",
			sessionId: normalizedSessionId,
			sessionPath: base,
			hydratedAt: new Date().toISOString(),
			sourceFiles,
			summary: {
				planFiles: planFiles.length,
				taskFiles: taskFiles.length,
				logFiles: logFiles.length,
				evidenceEntries: countEvidenceEntries(evidencePath),
				...summarizeTasks(tasks),
				activeSession: activeSession(root),
			},
		},
	};
}

function storeSnapshot(
	root: string,
	{ snapshot, tasks }: SessionProjection,
): void {
	const db = openDb(root);
	try {
		db.exec("BEGIN");
		try {
			db.query("DELETE FROM evidence WHERE session_id = ?").run(
				snapshot.sessionId,
			);
			db.query("DELETE FROM tasks WHERE session_id = ?").run(
				snapshot.sessionId,
			);
			db.query("DELETE FROM source_files WHERE session_id = ?").run(
				snapshot.sessionId,
			);
			db.query("DELETE FROM sessions WHERE session_id = ?").run(
				snapshot.sessionId,
			);

			db.query(
				"INSERT OR REPLACE INTO session_projection_versions(session_id,version) VALUES(?,?)",
			).run(snapshot.sessionId, PROJECTION_VERSION);
			const storedHash = sourceHash(snapshot.sourceFiles);
			db.query(
				`INSERT INTO sessions (session_id, hydrated_at, source_algorithm, source_hash, session_path) VALUES (?, ?, ?, ?, ?)`,
			).run(
				snapshot.sessionId,
				snapshot.hydratedAt,
				storedHash.algorithm,
				storedHash.hash,
				snapshot.sessionPath,
			);

			for (const file of snapshot.sourceFiles) {
				db.query(
					`INSERT INTO source_files (session_id, path, kind, source_hash) VALUES (?, ?, ?, ?)`,
				).run(snapshot.sessionId, file.path, file.kind, file.hash.hash);
			}

			const insertTask = db.query(
				"INSERT INTO tasks (session_id, task_id, state, owner, notes) VALUES (?, ?, ?, ?, ?)",
			);
			for (const task of tasks) {
				insertTask.run(
					task.session_id,
					task.task_id,
					task.state,
					task.owner,
					task.notes,
				);
			}

			const evidencePath = join(snapshot.sessionPath, ".evidence.jsonl");
			if (existsSync(evidencePath)) {
				for (const { line, lineNumber } of readTextLines(evidencePath)) {
					const trimmed = line.trim();
					if (!trimmed) {
						continue;
					}
					let parsed: Record<string, unknown>;
					try {
						parsed = JSON.parse(trimmed) as Record<string, unknown>;
					} catch {
						throw new Error(
							`Invalid evidence JSON at ${evidencePath}:${lineNumber}`,
						);
					}
					const evidenceId = typeof parsed.id === "string" ? parsed.id : null;
					const taskId =
						typeof parsed.task_id === "string"
							? parsed.task_id
							: typeof parsed.taskId === "string"
								? parsed.taskId
								: null;
					const createdAt =
						typeof parsed.created_at === "string"
							? parsed.created_at
							: typeof parsed.createdAt === "string"
								? parsed.createdAt
								: null;
					const command =
						typeof parsed.command === "string" ? parsed.command : null;
					const result =
						typeof parsed.result === "string" ? parsed.result : null;
					if (!evidenceId || !taskId || !createdAt || !command || !result) {
						throw new Error(
							`Incomplete evidence at ${evidencePath}:${lineNumber}`,
						);
					}
					db.query(
						`INSERT INTO evidence (session_id, evidence_id, task_id, created_at, command, result, exit_code, artifact, note, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					).run(
						snapshot.sessionId,
						evidenceId,
						taskId,
						createdAt,
						command,
						result,
						typeof parsed.exit_code === "number" ? parsed.exit_code : null,
						typeof parsed.artifact === "string" ? parsed.artifact : null,
						typeof parsed.note === "string" ? parsed.note : null,
						trimmed,
					);
				}
			}

			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	} finally {
		closeDb(db);
	}
}

function readProjection(
	root: string,
	normalizedSessionId: string,
	db: Database,
	includeTasks: boolean,
): SessionProjection | null {
	const sessionRow = db
		.query(
			`SELECT session_id, hydrated_at, source_algorithm, source_hash, session_path FROM sessions WHERE session_id = ?`,
		)
		.get(normalizedSessionId) as StoredSessionRow | null;
	if (!sessionRow) {
		return null;
	}
	const sourceRows = db
		.query(
			`SELECT path, kind, source_hash FROM source_files WHERE session_id = ? ORDER BY path ASC`,
		)
		.all(normalizedSessionId) as StoredSourceFile[];
	const taskRows = includeTasks
		? db
				.query<StoredTaskRow, [string]>(
					"SELECT session_id, task_id, state, owner, notes FROM tasks WHERE session_id = ? ORDER BY task_id",
				)
				.all(normalizedSessionId)
		: [];
	const counts = db
		.query<
			{ taskRows: number; openTasks: number; doneTasks: number },
			[string]
		>(
			"SELECT COUNT(*) AS taskRows, COUNT(CASE WHEN state NOT IN ('done','moved','abandoned') THEN 1 END) AS openTasks, COUNT(CASE WHEN state='done' THEN 1 END) AS doneTasks FROM tasks WHERE session_id=?",
		)
		.get(normalizedSessionId);
	const version = db
		.query(
			"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_projection_versions'",
		)
		.get()
		? (db
				.query<{ version: number }, [string]>(
					"SELECT version FROM session_projection_versions WHERE session_id=?",
				)
				.get(normalizedSessionId)?.version ?? 0)
		: 0;
	const evidence = db
		.query<{ count: number }, [string]>(
			"SELECT COUNT(*) AS count FROM evidence WHERE session_id = ?",
		)
		.get(normalizedSessionId);

	return {
		version,
		tasks: taskRows,
		snapshot: {
			kind: "afol_session_state_v1",
			sessionId: normalizedSessionId,
			sessionPath: sessionRow.session_path,
			hydratedAt: sessionRow.hydrated_at,
			sourceFiles: sourceRows.map((row) => ({
				path: row.path,
				kind: row.kind,
				hash: { algorithm: "sha256", hash: row.source_hash },
			})),
			summary: {
				planFiles: sourceRows.filter((row) => row.kind === "plan").length,
				taskFiles: sourceRows.filter((row) => row.kind === "task").length,
				logFiles: sourceRows.filter((row) => row.kind === "log").length,
				evidenceEntries: evidence?.count ?? 0,
				...(counts ?? summarizeTasks(taskRows)),
				activeSession: activeSession(root),
			},
		},
	};
}

function loadSnapshotFromDb(
	root: string,
	sessionId: string,
	db?: Database,
	includeTasks = false,
): SessionProjection | null {
	const normalizedSessionId = assertSessionId(sessionId);
	if (db) return readProjection(root, normalizedSessionId, db, includeTasks);
	const reader = openReadOnlyDb(root);
	if (!reader) return null;
	try {
		return readProjection(root, normalizedSessionId, reader.db, includeTasks);
	} finally {
		reader.close();
	}
}

function taskHash(tasks: StoredTaskRow[]): string {
	const rows = [...tasks].sort((a, b) => a.task_id.localeCompare(b.task_id));
	return computeSourceHash(
		JSON.stringify(
			rows.map(({ task_id, state, owner, notes }) => [
				task_id,
				state,
				owner,
				notes,
			]),
		),
	).hash;
}

function compareSnapshots(
	stored: SessionStateSnapshot,
	current: SessionStateSnapshot,
): SessionStateMismatch[] {
	const mismatches: SessionStateMismatch[] = [];
	const storedHashes = new Map(
		stored.sourceFiles.map((file) => [file.path, file.hash.hash]),
	);
	const currentHashes = new Map(
		current.sourceFiles.map((file) => [file.path, file.hash.hash]),
	);
	const paths = new Set([...storedHashes.keys(), ...currentHashes.keys()]);
	for (const path of [...paths].sort()) {
		const storedHash = storedHashes.get(path);
		const currentHash = currentHashes.get(path);
		if (storedHash !== currentHash) {
			mismatches.push({
				path,
				stored: storedHash ?? "missing",
				current: currentHash ?? "missing",
			});
		}
	}
	return mismatches;
}

/** Reconcile only after a complete live and archive scan; a failed scan cannot erase stored rows. */
export function discoverHydratableSessions(root: string): string[] {
	const wb = resolveProjectPaths(root).abs.wbDir;
	const ids = new Set<string>();
	for (const path of [wb, join(wb, "_archive")]) {
		if (!lstatSync(path, { throwIfNoEntry: false })) continue;
		if (realpathSync(path) !== path || !lstatSync(path).isDirectory())
			throw new Error("Partial session discovery: unsafe workbench directory.");
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			if (
				entry.name.startsWith(".") ||
				entry.name === "_archive" ||
				entry.name === "screenshots"
			)
				continue;
			if (entry.isSymbolicLink())
				throw new Error(
					`Partial session discovery: linked entry ${entry.name}`,
				);
			if (!entry.isDirectory()) continue;
			const id = entry.name;
			if (ids.has(id)) throw new Error(`Conflicting session: ${id}`);
			ids.add(id);
		}
	}
	return [...ids].sort();
}

export function reconcileHydratedSessions(
	root: string,
	observed: readonly string[],
) {
	const wb = resolveProjectPaths(root).abs.wbDir;
	if (!existsSync(wb) || !existsSync(resolveProjectPaths(root).abs.stateDb))
		return;
	const db = openDb(root);
	try {
		db.transaction(() => {
			const current = discoverHydratableSessions(root);
			if (JSON.stringify(current) !== JSON.stringify(observed))
				throw new Error(
					"Partial session discovery: workbench changed; retry hydration.",
				);
			const keep = new Set(current);
			for (const row of db
				.query<{ session_id: string }, []>("SELECT session_id FROM sessions")
				.all()) {
				if (keep.has(row.session_id)) continue;
				if (existsSync(sessionDir(root, row.session_id)))
					throw new Error("Workbench changed during reconciliation.");
				for (const table of [
					"tasks",
					"source_files",
					"evidence",
					"session_projection_versions",
					"sessions",
				])
					db.query(`DELETE FROM ${table} WHERE session_id = ?`).run(
						row.session_id,
					);
			}
		}).immediate();
	} finally {
		db.close();
	}
}

export function hydrateSession(
	root: string,
	sessionId: string,
): SessionStateSnapshot {
	const normalizedSessionId = assertSessionId(sessionId);
	return withSessionLock(root, normalizedSessionId, () => {
		const projection = buildSnapshotFromFiles(root, normalizedSessionId);
		storeSnapshot(root, projection);
		return projection.snapshot;
	});
}

export function loadSessionState(
	root: string,
	sessionId: string,
): SessionStateSnapshot | null {
	return loadSnapshotFromDb(root, sessionId)?.snapshot ?? null;
}

export function exportSessionState(
	root: string,
	sessionId: string,
): SessionStateSnapshot | null {
	return loadSessionState(root, sessionId);
}

export function validateSessionState(
	root: string,
	sessionId: string,
	db?: Database,
): SessionStateValidation {
	const normalizedSessionId = assertSessionId(sessionId);
	const projection = loadSnapshotFromDb(root, normalizedSessionId, db, true);
	if (!projection) {
		return {
			ok: false,
			sessionId: normalizedSessionId,
			sessionPath: sessionDir(root, normalizedSessionId),
			message: `No hydrated state found for ${normalizedSessionId}. Run afol hydrate -S ${normalizedSessionId}.`,
			hydratedAt: null,
			mismatches: [],
			storedSourceCount: 0,
			currentSourceCount: 0,
		};
	}
	const { snapshot: stored } = projection;
	const current = buildSnapshotFromFiles(root, normalizedSessionId);
	const mismatches = compareSnapshots(stored, current.snapshot);
	if (projection.version !== PROJECTION_VERSION)
		mismatches.push({
			path: "SQLite projection version",
			stored: String(projection.version),
			current: String(PROJECTION_VERSION),
		});
	if (mismatches.length === 0) {
		const storedHash = taskHash(projection.tasks);
		const currentHash = taskHash(current.tasks);
		if (storedHash !== currentHash) {
			mismatches.push({
				path: "tasks (SQLite projection)",
				stored: storedHash,
				current: currentHash,
			});
		}
	}
	return {
		ok: mismatches.length === 0,
		sessionId: normalizedSessionId,
		sessionPath: stored.sessionPath,
		message:
			mismatches.length === 0
				? `Hydrated state is current for ${normalizedSessionId}.`
				: `Hydrated state drift detected for ${normalizedSessionId}.`,
		hydratedAt: stored.hydratedAt,
		mismatches,
		storedSourceCount: stored.sourceFiles.length,
		currentSourceCount: current.snapshot.sourceFiles.length,
	};
}

export function isStale(root: string, sessionId: string): boolean {
	return !validateSessionState(root, sessionId).ok;
}

export function sessionSnapshot(
	root: string,
	sessionId: string,
): SessionStateSnapshot | null {
	return loadSessionState(root, sessionId);
}
