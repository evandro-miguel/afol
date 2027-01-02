import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	envelopeErr,
	envelopeOk,
	type ResultEnvelope,
	stringifyEnvelope,
} from "../core/envelope";
import {
	defaultOperationContext,
	type OperationContext,
	requiresApproval,
} from "../core/operation-context";
import {
	atomicWriteBytes,
	atomicWriteText,
	isAfolAtomicTempName,
} from "../services/io/atomic";
import {
	syncDirectoryDurablyIfSupported,
	syncFileDurably,
	syncParentEntries,
} from "../services/io/durable-sync";
import { assertReplacementMetadata } from "../services/io/replacement-metadata";
import {
	withExternalPathLock,
	withResourceLocks,
	withSessionLock,
} from "../services/io/session-lock";
import { rebuildProjectIndexes } from "../services/local-state/project-indexes";
import { rebuildWorkBenchIndex } from "../services/local-state/workbench-index";
import {
	createMutationId,
	loadMutationJournal,
	loadMutationJournalStrict,
	type MutationRecord,
	mutationJournalPath,
	withMutationJournalLock,
} from "../services/mutations/journal";
import {
	CANONICAL_PROJECT_CONFIG_PATH,
	resolvePathsFromConfig,
	resolveProjectPaths,
} from "../services/project/paths";
import { resolveProjectWritePath } from "../services/project/root";
import { validateMutationRuntime } from "../services/state/validate";
import {
	checkTemplateUpdate,
	formatUpdateCheck,
	type OwnershipCounts,
	type UpdateCheckResult,
	type UpdateOperation,
} from "../services/update/check";
import { assertTaskInProgress } from "../services/workbench/lifecycle";
import { buildNextStepLines } from "../services/workbench/next-step";
import {
	defaultAllowGlobalFallback,
	resolveSession as resolveImplicitSessionFull,
} from "../services/workbench/session-context";

function resolveImplicitSession(root: string): { session: string } | null {
	return resolveImplicitSessionFull(root, {
		allowGlobalFallback: defaultAllowGlobalFallback(),
	});
}
import {
	backupPath as makeBackupPath,
	normalizeHash,
	plannedBackupPath,
	readJournalBackupBytes,
} from "./file/shared";
import { type CommandIo, DEFAULT_IO } from "./io";

type UpdateSubcommand = "check" | "preview" | "apply" | "rollback";

type WritableUpdateOperation = Extract<
	UpdateOperation,
	{ kind: "create" | "update-managed" | "remove-stale" }
>;

type UpdateChangeSummary = {
	total: number;
	create: number;
	update: number;
	remove: number;
	conflict: number;
	preserve: number;
	paths: string[];
	pathsTruncated: boolean;
	conflictPaths: string[];
	conflictPathsTruncated: boolean;
};

type UpdateCheckJsonSummary = {
	hasSource: boolean;
	currentRevision: string;
	sourceRevision: string;
	upToDate: boolean;
	changes: UpdateChangeSummary;
	ownershipSource: OwnershipCounts;
	ownershipCurrent: OwnershipCounts;
};

type UpdateJsonData = UpdateCheckResult | UpdateCheckJsonSummary;

const MAX_COMPACT_UPDATE_PATHS = 16;

type ParsedUpdateArgs = {
	dryRun: boolean;
	json: boolean;
	verbose: boolean;
	session: string;
	taskId: string;
	reason: string;
	allowUnboundContext: boolean;
	batchId: string;
};

function normalizeSubcommand(value: string | undefined): UpdateSubcommand {
	if (!value || value.startsWith("-") || value === "check" || value === "ck") {
		return "check";
	}
	if (value === "preview" || value === "plan") {
		return "preview";
	}
	if (value === "apply" || value === "ap") {
		return "apply";
	}
	if (value === "rollback") return "rollback";
	throw new Error(`Unknown update command: ${value}`);
}

function isWritableOperation(
	operation: UpdateOperation,
): operation is WritableUpdateOperation {
	return (
		operation.kind === "create" ||
		operation.kind === "update-managed" ||
		operation.kind === "remove-stale"
	);
}

function parseUpdateArgs(values: string[]): ParsedUpdateArgs {
	const parsed: ParsedUpdateArgs = {
		dryRun: false,
		json: false,
		verbose: false,
		session: "",
		taskId: "",
		reason: "",
		allowUnboundContext: false,
		batchId: "",
	};

	for (let index = 0; index < values.length; index += 1) {
		const value = values[index];
		if (value === "--json" || value === "-j") {
			parsed.json = true;
			continue;
		}
		if (value === "--verbose" || value === "-v") {
			parsed.verbose = true;
			continue;
		}
		if (value === "--dry-run") {
			parsed.dryRun = true;
			continue;
		}
		if (value === "--allow-unbound-context") {
			parsed.allowUnboundContext = true;
			continue;
		}
		if (value === "--batch-id") {
			const next = values[index + 1];
			if (!next) throw new Error("Missing value for --batch-id");
			parsed.batchId = next;
			index += 1;
			continue;
		}
		if (value === "--session" || value === "-S") {
			const next = values[index + 1];
			if (!next) {
				throw new Error("Missing value for --session");
			}
			parsed.session = next;
			index += 1;
			continue;
		}
		if (value === "--task-id" || value === "-T") {
			const next = values[index + 1];
			if (!next) {
				throw new Error("Missing value for --task-id");
			}
			parsed.taskId = next;
			index += 1;
			continue;
		}
		if (value === "--reason") {
			const next = values[index + 1];
			if (!next) {
				throw new Error("Missing value for --reason");
			}
			parsed.reason = next;
			index += 1;
			continue;
		}
		throw new Error(`Unknown update argument: ${value}`);
	}

	return parsed;
}

function requireApplyContext(
	args: ParsedUpdateArgs,
	allowUnboundContext = false,
	projectRoot = "",
): void {
	if (allowUnboundContext) {
		if (!args.reason.trim()) {
			throw new Error("Real update apply requires --reason.");
		}
		return;
	}
	if (!args.session.trim() || !args.taskId.trim() || !args.reason.trim()) {
		let guidance = "";
		if (projectRoot) {
			try {
				const resolved =
					resolveImplicitSession(projectRoot)?.session ?? "";
				const session = args.session.trim() || resolved;
				if (session) {
					guidance = `\n${buildNextStepLines(projectRoot, {
						command: "update apply",
						session,
						tail: "--reason \"<why>\"",
					}).join("\n")}`;
				} else {
					guidance =
						"\nNo live session found; create one with afol new <theme> -t \"T-01 <task>\", start the task with afol st, then retry.";
				}
			} catch {
				guidance = "";
			}
		}
		throw new Error(
			"Real update apply requires --session, --task-id, and --reason." +
				guidance,
		);
	}
}

function allowUnboundContextEnabled(
	env: Record<string, string | undefined> = process.env,
): boolean {
	return env.AFOL_CI === "1" || env.AFOL_TEST === "1";
}

function requireAllowedUnboundContext(): void {
	if (!allowUnboundContextEnabled()) {
		throw new Error(
			"--allow-unbound-context requires AFOL_CI=1 or AFOL_TEST=1.",
		);
	}
}

function writeAtomically(
	absolutePath: string,
	relativePath: string,
	mutationId: string,
	content: string | Uint8Array,
	mode?: number | null,
	syncDirectory = true,
): void {
	void relativePath;
	void mutationId;
	const options = mode == null ? { syncDirectory } : { mode, syncDirectory };
	if (typeof content === "string")
		atomicWriteText(absolutePath, content, options);
	else atomicWriteBytes(absolutePath, content, options);
}

type UpdateApplyRuntime = {
	beforeBackupSync?: (path: string) => void;
	failAfterWriteCount?: number | undefined;
	failAfterPrepared?: boolean | undefined;
	failBeforeJournalAppend?: boolean | undefined;
	failBeforeRollbackJournalAppend?: boolean | undefined;
	failLocalStateIndexRebuild?: boolean | undefined;
	cliRoot?: string | undefined;
	invocationPath?: string | undefined;
	beforeLockedReplan?: (() => void) | undefined;
	removedTemplatePaths?: readonly string[] | undefined;
	beforeRollbackLockedValidation?: (() => void) | undefined;
};

type StagedUpdateOperation = {
	operation: WritableUpdateOperation;
	absolutePath: string;
	beforeExisted: boolean;
	beforeIsDirectory: boolean;
	backupPath: string | null;
	mutationId: string;
	record: MutationRecord & { kind: "update" };
};

function resultEnvelope<T extends object>(
	data: T,
	action: string,
	exitCode: number,
): ResultEnvelope<T> {
	return exitCode === 0
		? envelopeOk(data, { action, exitCode })
		: {
				schema: "afol.result/v1",
				ok: false,
				action,
				exit_code: exitCode,
				data,
			};
}

function summarizeUpdateChanges(
	result: UpdateCheckResult,
): UpdateChangeSummary {
	const counts: UpdateChangeSummary = {
		total: 0,
		create: 0,
		update: 0,
		remove: 0,
		conflict: 0,
		preserve: 0,
		paths: [],
		pathsTruncated: false,
		conflictPaths: [],
		conflictPathsTruncated: false,
	};

	for (const operation of result.operations) {
		if (operation.kind === "skip-identical") {
			continue;
		}
		counts.total += 1;
		if (counts.paths.length < MAX_COMPACT_UPDATE_PATHS) {
			counts.paths.push(operation.path);
		} else {
			counts.pathsTruncated = true;
		}
		if (operation.kind === "create") {
			counts.create += 1;
			continue;
		}
		if (operation.kind === "update-managed") {
			counts.update += 1;
			continue;
		}
		if (operation.kind === "remove-stale") {
			counts.remove += 1;
			continue;
		}
		if (operation.kind === "preserve-project-owned") {
			counts.preserve += 1;
			continue;
		}
		if (operation.kind === "conflict") {
			counts.conflict += 1;
			if (counts.conflictPaths.length < MAX_COMPACT_UPDATE_PATHS) {
				counts.conflictPaths.push(operation.path);
			} else {
				counts.conflictPathsTruncated = true;
			}
		}
	}

	return counts;
}

function jsonResultData(
	result: UpdateCheckResult,
	verbose: boolean,
): UpdateJsonData {
	return verbose
		? result
		: {
				hasSource: result.hasSource,
				currentRevision: result.currentRevision,
				sourceRevision: result.sourceRevision,
				upToDate: result.upToDate,
				changes: summarizeUpdateChanges(result),
				ownershipSource: result.ownershipSource,
				ownershipCurrent: result.ownershipCurrent,
			};
}

function writeJsonResult(
	io: CommandIo,
	action: string,
	result: UpdateCheckResult,
	exitCode: number,
	verbose: boolean,
): void {
	io.stdout(
		stringifyEnvelope(
			resultEnvelope(jsonResultData(result, verbose), action, exitCode),
		),
	);
}

// Installing the canonical config must not strand an in-flight batch in
// a journal or backup directory that a fresh process will no longer read.
function assertStableUpdateStorage(
	projectRoot: string,
	operations: UpdateOperation[],
): void {
	const config = operations
		.filter(isWritableOperation)
		.find((op) => op.path === CANONICAL_PROJECT_CONFIG_PATH);
	if (!config) return;
	const current = resolveProjectPaths(projectRoot).abs;
	if (config.kind === "remove-stale")
		throw new Error(
			"UPDATE_STORAGE_CHANGE: preserve the canonical config during template updates.",
		);
	const next = resolvePathsFromConfig(
		projectRoot,
		JSON.parse(config.nextContent),
	).abs;
	if (
		current.lockFile !== next.lockFile ||
		current.mutationsDir !== next.mutationsDir ||
		current.mutationBackupsDir !== next.mutationBackupsDir
	)
		throw new Error(
			"UPDATE_STORAGE_CHANGE: preserve the current lock, journal and backup locations in the canonical project config before retrying.",
		);
}

function stageUpdateOperations(
	projectRoot: string,
	operations: UpdateOperation[],
	context: Pick<ParsedUpdateArgs, "session" | "taskId" | "reason">,
): StagedUpdateOperation[] {
	const batchId = createMutationId();
	return operations.filter(isWritableOperation).flatMap((operation) => {
		const resolved = resolveProjectWritePath(projectRoot, operation.path);
		if (!resolved.ok) {
			throw new Error(resolved.error);
		}
		const absolutePath = resolved.value.path;
		const beforeExisted = existsSync(absolutePath);
		const beforeIsDirectory = beforeExisted
			? statSync(absolutePath).isDirectory()
			: false;
		const beforeBytes =
			beforeExisted && !beforeIsDirectory ? readFileSync(absolutePath) : null;
		const beforeMode =
			beforeExisted && !beforeIsDirectory
				? statSync(absolutePath).mode & 0o7777
				: null;
		const afterMode =
			operation.kind === "remove-stale"
				? null
				: (beforeMode ?? 0o666 & ~process.umask());
		const afterBytes =
			operation.kind === "remove-stale"
				? null
				: Buffer.from(operation.nextContent, "utf8");
		const mutationId = createMutationId();
		const backupPath = beforeExisted
			? plannedBackupPath(projectRoot, mutationId, operation.path)
			: null;

		return [
			{
				operation,
				absolutePath,
				beforeExisted,
				beforeIsDirectory,
				backupPath,
				mutationId,
				record: {
					id: mutationId,
					ts: new Date().toISOString(),
					kind: "update",
					status: "prepared",
					dryRun: false,
					session: context.session,
					taskId: context.taskId,
					reason: context.reason,
					sourcePath: operation.path,
					beforeHash: beforeBytes !== null ? normalizeHash(beforeBytes) : null,
					afterHash: afterBytes !== null ? normalizeHash(afterBytes) : null,
					beforeDigest:
						beforeBytes === null ? null : normalizeHash(beforeBytes),
					afterDigest: afterBytes === null ? null : normalizeHash(afterBytes),
					backupDigest:
						beforeBytes === null ? null : normalizeHash(beforeBytes),
					beforeMode,
					afterMode,
					backupPath,
					beforeExisted,
					source: "afol-update",
					batchId,
					...(operation.diff ? { diffPreview: operation.diff } : {}),
				},
			},
		];
	});
}

type ValidatedUpdateBackup = { bytes: Buffer; mode: number };

function readValidatedUpdateBackup(
	projectRoot: string,
	record: MutationRecord & { kind: "update" },
	messagePrefix: string,
): ValidatedUpdateBackup | null {
	if (!record.beforeExisted) return null;
	let bytes: Buffer | null;
	try {
		bytes = readJournalBackupBytes(projectRoot, record.backupPath);
	} catch {
		throw new Error(`${messagePrefix}-backup-unsafe:${record.sourcePath}`);
	}
	if (!bytes)
		throw new Error(`${messagePrefix}-backup-missing:${record.sourcePath}`);
	const digest = normalizeHash(bytes);
	const expectedDigest = record.beforeDigest ?? record.beforeHash ?? null;
	if (
		record.beforeDigest == null &&
		(bytes.toString("utf8").includes("\uFFFD") ||
			(digest !== expectedDigest &&
				normalizeHash(bytes.toString("utf8")) === expectedDigest))
	) {
		throw new Error(
			`${messagePrefix}-backup-legacy-unverifiable:${record.sourcePath} Old text hash cannot verify original bytes. Preserve the backup and compare with a known-good copy.`,
		);
	}
	if (
		expectedDigest === null ||
		digest !== expectedDigest ||
		(record.backupDigest != null && digest !== record.backupDigest)
	)
		throw new Error(
			`${messagePrefix}-backup-digest-mismatch:${record.sourcePath}`,
		);
	const expectedMode = record.beforeMode ?? null;
	let mode: number;
	try {
		mode = statSync(record.backupPath as string).mode & 0o7777;
	} catch {
		throw new Error(`${messagePrefix}-backup-unsafe:${record.sourcePath}`);
	}
	if (expectedMode !== null && mode !== expectedMode)
		throw new Error(
			`${messagePrefix}-backup-mode-mismatch:${record.sourcePath}`,
		);
	return { bytes, mode };
}

function updateRecordMatchesState(
	record: MutationRecord & { kind: "update" },
	absolutePath: string,
	state: "before" | "after",
): boolean {
	const exists = existsSync(absolutePath);
	const expectedDigest =
		state === "before"
			? (record.beforeDigest ?? record.beforeHash ?? null)
			: (record.afterDigest ?? record.afterHash ?? null);
	const expectedExists =
		state === "before"
			? record.beforeExisted === true
			: expectedDigest !== null;
	if (exists !== expectedExists) return false;
	if (!exists) return expectedDigest === null;
	try {
		if (!statSync(absolutePath).isFile() || expectedDigest === null)
			return false;
		if (normalizeHash(readFileSync(absolutePath)) !== expectedDigest)
			return false;
		const expectedMode =
			state === "before" ? record.beforeMode : record.afterMode;
		return (
			expectedMode == null ||
			(statSync(absolutePath).mode & 0o7777) === expectedMode
		);
	} catch {
		return false;
	}
}

function hasPendingUpdateRecovery(projectRoot: string): boolean {
	const snapshot = loadMutationJournalStrict(projectRoot);
	const terminalIds = new Set(
		snapshot.records
			.filter((record) =>
				["applied", "committed", "rolled_back"].includes(record.status),
			)
			.map((record) => record.id),
	);
	return snapshot.records.some(
		(record) =>
			record.status === "prepared" &&
			!terminalIds.has(record.id) &&
			((record.kind === "update" && record.source === "afol-update") ||
				(record.kind === "undo" && record.source === "afol-update")),
	);
}

function restoreUpdateRecordBefore(
	absolutePath: string,
	record: MutationRecord & { kind: "update" },
	backup: ValidatedUpdateBackup | null,
	syncDirectory = true,
): void {
	if (!record.beforeExisted) {
		rmSync(absolutePath, { recursive: true, force: true });
		return;
	}
	if (!backup) throw new Error(`recovery-backup-missing:${record.sourcePath}`);
	writeAtomically(
		absolutePath,
		record.sourcePath,
		record.id,
		backup.bytes,
		record.beforeMode ?? backup.mode,
		syncDirectory,
	);
}

function restoreAppliedOperations(
	projectRoot: string,
	staged: StagedUpdateOperation[],
): void {
	for (let index = staged.length - 1; index >= 0; index -= 1) {
		const entry = staged[index];
		if (!entry) {
			continue;
		}
		if (entry.beforeExisted) {
			if (entry.beforeIsDirectory) {
				rmSync(entry.absolutePath, { recursive: true, force: true });
				if (entry.backupPath) {
					cpSync(entry.backupPath, entry.absolutePath, { recursive: true });
				}
				continue;
			}
			const backup = readValidatedUpdateBackup(
				projectRoot,
				entry.record as MutationRecord & { kind: "update" },
				"rollback",
			);
			restoreUpdateRecordBefore(
				entry.absolutePath,
				entry.record as MutationRecord & { kind: "update" },
				backup,
			);
			continue;
		}
		rmSync(entry.absolutePath, { recursive: true, force: true });
	}
}

class PublishedJournalSyncError extends Error {}

function checkedUpdateJournal(root: string) {
	const path = mutationJournalPath(root);
	assertReplacementMetadata(path);
	const stat = existsSync(path) ? lstatSync(path) : undefined;
	if (stat && (!stat.isFile() || stat.nlink !== 1))
		throw new Error(
			"UPDATE_RECOVERY_REQUIRED: preserve the linked journal and inspect its location.",
		);
	return { path, stat };
}

// All callers hold the journal lock. A reader sees either the previous
// journal or the complete batch, even if the process exits during a write.
function publishUpdateRecords(root: string, rows: MutationRecord[]): void {
	if (!rows.length) return;
	if (rows.some((row) => row.status !== "prepared")) {
		const paths = rows.map((row) => {
			const resolved = resolveProjectWritePath(root, row.sourcePath);
			if (!resolved.ok) throw new Error(resolved.error);
			return resolved.value.path;
		});
		syncParentEntries(root, paths);
	}
	const { path, stat } = checkedUpdateJournal(root);
	const previous = stat ? readFileSync(path) : Buffer.alloc(0);
	const separator = previous.length && previous.at(-1) !== 10 ? "\n" : "";
	const payload = Buffer.from(
		`${separator}${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
	);
	atomicWriteBytes(
		path,
		Buffer.concat([previous, payload]),
		stat
			? { mode: stat.mode, uid: stat.uid, gid: stat.gid, syncDirectory: false }
			: { syncDirectory: false },
	);
	try {
		syncParentEntries(root, [path]);
	} catch (cause) {
		// The rename is visible. Never compensate by writing a contradictory outcome.
		throw new PublishedJournalSyncError(
			"UPDATE_RECOVERY_REQUIRED: journal replaced but directory sync failed. Preserve the journal and verify the batch before retrying.",
			{ cause },
		);
	}
}

function applyUpdateOperations(
	projectRoot: string,
	context: Pick<ParsedUpdateArgs, "session" | "taskId" | "reason">,
	runtime: UpdateApplyRuntime = {},
	assertLockedWriteAllowed: (() => void) | undefined = undefined,
): { batchId: string | null; result: UpdateCheckResult } {
	return withSessionLock(projectRoot, "__scaffold-update__", () => {
		if (hasPendingUpdateRecovery(projectRoot)) assertLockedWriteAllowed?.();
		const recoveredBatchId = recoverInterruptedUpdateBatches(projectRoot);
		runtime.beforeLockedReplan?.();
		const result = checkTemplateUpdate(
			projectRoot,
			runtime.removedTemplatePaths,
		);
		if (result.operations.some((operation) => operation.kind === "conflict")) {
			throw new Error("update-conflict-after-replan");
		}
		if (result.operations.some(isWritableOperation)) {
			assertLockedWriteAllowed?.();
		}
		const normalizedContext = {
			...context,
			session: context.session.trim() || "__ci__",
			taskId: context.taskId.trim() || "__unbound__",
		};
		assertStableUpdateStorage(projectRoot, result.operations);
		const staged = stageUpdateOperations(
			projectRoot,
			result.operations,
			normalizedContext,
		);
		if (staged.length === 0) {
			return { batchId: recoveredBatchId, result };
		}
		return withMutationJournalLock(projectRoot, () =>
			withResourceLocks(
				projectRoot,
				staged.map((entry) => entry.absolutePath),
				() => {
					for (const entry of staged) {
						const exists = existsSync(entry.absolutePath);
						if (exists !== entry.beforeExisted)
							throw new Error(`update-stale-existence:${entry.operation.path}`);
						if (
							exists &&
							!entry.beforeIsDirectory &&
							normalizeHash(readFileSync(entry.absolutePath)) !==
								(entry.record.beforeDigest ?? entry.record.beforeHash)
						)
							throw new Error(`update-stale-hash:${entry.operation.path}`);
					}

					for (const entry of staged) {
						assertReplacementMetadata(entry.absolutePath);
						if (entry.backupPath) assertReplacementMetadata(entry.backupPath);
					}
					const applied: StagedUpdateOperation[] = [];
					publishUpdateRecords(
						projectRoot,
						staged.map((entry) => entry.record),
					);
					try {
						if (runtime.failAfterPrepared)
							throw new Error(
								"Injected update apply failure after prepared journal",
							);
						const backupPaths: string[] = [];
						for (const entry of staged) {
							if (!entry.backupPath) continue;
							mkdirSync(dirname(entry.backupPath), { recursive: true });
							cpSync(entry.absolutePath, entry.backupPath, { recursive: true });
							readValidatedUpdateBackup(
								projectRoot,
								entry.record as MutationRecord & { kind: "update" },
								"update",
							);
							runtime.beforeBackupSync?.(entry.backupPath);
							syncFileDurably(entry.backupPath);
							backupPaths.push(entry.backupPath);
						}
						syncParentEntries(projectRoot, backupPaths);
						for (const entry of staged) {
							if (entry.operation.kind === "remove-stale") {
								rmSync(entry.absolutePath, { recursive: true, force: true });
								applied.push(entry);
								if (
									typeof runtime.failAfterWriteCount === "number" &&
									applied.length >= runtime.failAfterWriteCount
								) {
									throw new Error("Injected update apply failure after write");
								}
								continue;
							}
							const dir = dirname(entry.absolutePath);
							if (!existsSync(dir)) {
								mkdirSync(dir, { recursive: true });
							}
							writeAtomically(
								entry.absolutePath,
								entry.operation.path,
								entry.mutationId,
								entry.operation.nextContent,
								entry.record.afterMode,
								false,
							);
							// Register a successful rename before the parent sync can fail.
							applied.push(entry);
							syncDirectoryDurablyIfSupported(dir);
							if (
								typeof runtime.failAfterWriteCount === "number" &&
								applied.length >= runtime.failAfterWriteCount
							) {
								throw new Error("Injected update apply failure after write");
							}
						}

						if (runtime.failBeforeJournalAppend) {
							throw new Error(
								"Injected update apply failure before journal append",
							);
						}

						publishUpdateRecords(
							projectRoot,
							staged.map((entry) => ({
								...entry.record,
								status: "committed" as const,
							})),
						);
					} catch (error) {
						if (error instanceof PublishedJournalSyncError) throw error;
						restoreAppliedOperations(projectRoot, applied);
						try {
							if (runtime.failBeforeRollbackJournalAppend) {
								throw new Error(
									"Injected update rollback journal append failure",
								);
							}
							publishUpdateRecords(
								projectRoot,
								staged.map((entry) => ({
									...entry.record,
									status: "rolled_back" as const,
								})),
							);
						} catch (journalError) {
							throw new Error(
								`INTEGRITY_ERROR: update apply (batch ${staged[0]?.record.batchId ?? "unknown"}) rolled back on disk but rollback journal write failed: ${(journalError as Error).message}. Original error: ${(error as Error).message}`,
							);
						}
						throw error;
					}
					return { batchId: staged[0]?.record.batchId ?? null, result };
				},
			),
		);
	});
}

type UpdateRollbackResult = {
	status: "rolled-back" | "blocked";
	batchId: string;
	message?: string;
};
type CommittedUpdateRecord = MutationRecord & {
	kind: "update";
	beforeExisted?: boolean;
	backupPath?: string | null;
	afterHash?: string | null;
};

// Terminal rows are written only after the entire batch reaches one state.
// A complete prefix therefore constrains every member, even rows still pending.
function assertTerminalOutcome(
	history: MutationRecord[],
	batch: MutationRecord[],
	committed: boolean,
	rolledBack: boolean,
): void {
	const ids = new Set(batch.map((record) => record.id));
	for (const row of history) {
		if (!ids.has(row.id)) continue;
		if (
			(row.status === "committed" && !committed) ||
			(row.status === "rolled_back" && !rolledBack)
		) {
			throw new Error(
				`UPDATE_RECOVERY_REQUIRED: batch ${row.batchId} conflicts with a recorded terminal result. Preserve files, journal and backups for review.`,
			);
		}
	}
}

/**
 * Removes temporary files AFOL itself created for the batch targets and
 * never renamed into place because the process died. Matches the exact
 * atomic-write name pattern per target file — never a wide `*.tmp`.
 */
function removeAfolTempLeftovers(absolutePaths: string[]): void {
	const byDir = new Map<string, Set<string>>();
	for (const absolutePath of absolutePaths) {
		const dir = dirname(absolutePath);
		const names = byDir.get(dir) ?? new Set<string>();
		names.add(basename(absolutePath));
		byDir.set(dir, names);
	}
	for (const [dir, names] of byDir) {
		let entries: string[] = [];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			for (const name of names) {
				if (!isAfolAtomicTempName(name, entry)) {
					continue;
				}
				try {
					rmSync(join(dir, entry), { force: true });
				} catch {
					// A leftover temp file never blocks recovery.
				}
			}
		}
	}
}

function recoverInterruptedUpdateBatches(
	projectRoot: string,
	requestedBatch?: string,
): string | null {
	let recoveredBatchId: string | null = null;
	withMutationJournalLock(projectRoot, () => {
		const snapshot = loadMutationJournalStrict(projectRoot);
		const recoverableUndoIds = new Set(
			snapshot.records
				.filter(
					(record) =>
						record.kind === "undo" &&
						record.status === "prepared" &&
						record.source === "afol-update",
				)
				.map((record) => record.id),
		);
		const corruption = snapshot.issues.filter(
			(issue) =>
				!issue.startsWith("unmatched-prepared:") &&
				!(
					issue.startsWith("unrecoverable-prepared-undo:") &&
					recoverableUndoIds.has(
						issue.slice("unrecoverable-prepared-undo:".length),
					)
				),
		);
		if (corruption.length > 0)
			throw new Error(
				`UPDATE_RECOVERY_REQUIRED: Mutation journal corruption: ${corruption.join("; ")}. Preserve the journal and backups. Compare with an intact copy before retrying.`,
			);
		const terminalIds = new Set(
			snapshot.records
				.filter((record) =>
					["applied", "committed", "rolled_back"].includes(record.status),
				)
				.map((record) => record.id),
		);
		const prepared = snapshot.records.filter(
			(record) => record.status === "prepared" && !terminalIds.has(record.id),
		);
		if (
			requestedBatch &&
			prepared.some(
				(row) => row.source === "afol-update" && row.batchId !== requestedBatch,
			)
		)
			throw new Error(
				"rollback-other-batch-pending: inspect and recover the pending batch by its own ID first",
			);
		if (prepared.some((row) => row.source === "afol-update"))
			checkedUpdateJournal(projectRoot);
		const unresolvedUpdates = prepared.filter(
			(record) => record.kind === "update" && record.source === "afol-update",
		) as Array<MutationRecord & { kind: "update" }>;
		const updateBatches = new Map<string, typeof unresolvedUpdates>();
		for (const record of unresolvedUpdates) {
			if (!record.batchId)
				throw new Error(
					`UPDATE_RECOVERY_REQUIRED: mutation ${record.id} has no batch id; preserve the journal and backups, then inspect the update targets before retrying.`,
				);
			const batch = updateBatches.get(record.batchId) ?? [];
			batch.push(record);
			updateBatches.set(record.batchId, batch);
		}

		for (const [batchId, activeRecords] of updateBatches) {
			const batchRecords = new Map<
				string,
				MutationRecord & { kind: "update" }
			>();
			for (const candidate of snapshot.records) {
				if (
					candidate.kind !== "update" ||
					candidate.source !== "afol-update" ||
					candidate.batchId !== batchId
				)
					continue;
				const prior = batchRecords.get(candidate.id);
				if (!prior || candidate.status === "prepared")
					batchRecords.set(
						candidate.id,
						candidate as MutationRecord & { kind: "update" },
					);
			}
			for (const active of activeRecords)
				if (!batchRecords.has(active.id)) batchRecords.set(active.id, active);
			const records = [...batchRecords.values()];
			const planned = records.map((record) => {
				const resolved = resolveProjectWritePath(
					projectRoot,
					record.sourcePath,
				);
				if (!resolved.ok)
					throw new Error(
						`UPDATE_RECOVERY_REQUIRED: batch ${batchId} target path is unsafe; preserve the journal and backups, then inspect the target before retrying.`,
					);
				return { record, absolutePath: resolved.value.path };
			});
			withResourceLocks(
				projectRoot,
				planned.map((entry) => entry.absolutePath),
				() => {
					for (const entry of planned)
						assertReplacementMetadata(entry.absolutePath);
					const states = planned.map((entry) => ({
						...entry,
						before: updateRecordMatchesState(
							entry.record,
							entry.absolutePath,
							"before",
						),
						after: updateRecordMatchesState(
							entry.record,
							entry.absolutePath,
							"after",
						),
					}));
					if (states.some((entry) => !entry.before && !entry.after))
						throw new Error(
							`UPDATE_RECOVERY_REQUIRED: batch ${batchId} has target drift; preserve the journal and backups, compare targets with recorded digests, then retry update apply or rollback.`,
						);
					// A prior process can exit after rename but before its directory sync.
					// Include targets whose terminal rows were already present.
					for (const entry of states)
						if (existsSync(entry.absolutePath))
							syncFileDurably(entry.absolutePath);
					syncParentEntries(
						projectRoot,
						states.map((entry) => entry.absolutePath),
					);
					const allBefore = states.every((entry) => entry.before);
					const allAfter = states.every((entry) => entry.after);
					assertTerminalOutcome(snapshot.records, records, allAfter, allBefore);
					if (allAfter) {
						recoveredBatchId = batchId;
						// Legacy writers could publish targets without syncing backup data.
						const backupPaths: string[] = [];
						for (const { record } of states) {
							const backup = readValidatedUpdateBackup(
								projectRoot,
								record,
								"recovery",
							);
							if (backup && record.backupPath) {
								syncFileDurably(record.backupPath);
								backupPaths.push(record.backupPath);
							}
						}
						syncParentEntries(projectRoot, backupPaths);
						publishUpdateRecords(
							projectRoot,
							activeRecords.map((record) => ({
								...record,
								status: "committed" as const,
							})),
						);
						return;
					}
					if (!allBefore) {
						const restoreTargets = states.filter((entry) => !entry.before);
						const backups = restoreTargets.map((entry) => ({
							...entry,
							backup: readValidatedUpdateBackup(
								projectRoot,
								entry.record,
								"recovery",
							),
						}));
						for (const entry of backups)
							restoreUpdateRecordBefore(
								entry.absolutePath,
								entry.record,
								entry.backup,
							);
					}
					publishUpdateRecords(
						projectRoot,
						activeRecords.map((record) => ({
							...record,
							status: "rolled_back" as const,
						})),
					);
					removeAfolTempLeftovers(planned.map((entry) => entry.absolutePath));
				},
			);
		}

		const currentSnapshot = loadMutationJournalStrict(projectRoot);
		const currentTerminalIds = new Set(
			currentSnapshot.records
				.filter((record) =>
					["applied", "committed", "rolled_back"].includes(record.status),
				)
				.map((record) => record.id),
		);
		const pendingUndo = currentSnapshot.records.filter(
			(record) =>
				record.status === "prepared" &&
				record.kind === "undo" &&
				record.source === "afol-update" &&
				!currentTerminalIds.has(record.id),
		) as Array<MutationRecord & { kind: "undo" }>;
		const undoBatches = new Map<string, typeof pendingUndo>();
		for (const record of pendingUndo) {
			if (!record.batchId)
				throw new Error(
					`UPDATE_RECOVERY_REQUIRED: undo ${record.id} has no batch id; preserve the journal and backups, then inspect the update targets before retrying.`,
				);
			const batch = undoBatches.get(record.batchId) ?? [];
			batch.push(record);
			undoBatches.set(record.batchId, batch);
		}
		for (const [batchId, activeUndos] of undoBatches) {
			// A retry may follow an earlier, fully cancelled undo attempt.
			const cancelled = new Set(
				currentSnapshot.records
					.filter((row) => row.kind === "undo" && row.status === "rolled_back")
					.map((row) => row.id),
			);
			const undoByTarget = new Map<string, MutationRecord & { kind: "undo" }>();
			for (const candidate of currentSnapshot.records) {
				if (
					candidate.kind === "undo" &&
					!cancelled.has(candidate.id) &&
					candidate.source === "afol-update" &&
					candidate.batchId === batchId
				) {
					const prior = undoByTarget.get(candidate.targetMutationId);
					if (!prior || candidate.status === "prepared")
						undoByTarget.set(
							candidate.targetMutationId,
							candidate as MutationRecord & { kind: "undo" },
						);
				}
			}
			const committedTargets = currentSnapshot.records.filter(
				(row): row is MutationRecord & { kind: "update" } =>
					row.kind === "update" &&
					row.source === "afol-update" &&
					row.batchId === batchId &&
					row.status === "committed",
			);
			const expectedTargetIds = new Set(committedTargets.map((row) => row.id));
			if ([...undoByTarget.keys()].some((id) => !expectedTargetIds.has(id)))
				throw new Error(
					"UPDATE_RECOVERY_REQUIRED: unknown undo target. Preserve the journal and backups.",
				);
			if (undoByTarget.size !== expectedTargetIds.size) {
				// A truncated prepare can only be cancelled when every committed
				// target still matches the applied version and no undo was confirmed.
				const paths = committedTargets.map((target) => {
					const result = resolveProjectWritePath(
						projectRoot,
						target.sourcePath,
					);
					if (!result.ok) throw new Error(result.error);
					return { target, path: result.value.path };
				});
				withResourceLocks(
					projectRoot,
					paths.map((item) => item.path),
					() => {
						for (const item of paths) assertReplacementMetadata(item.path);
						if (
							activeUndos.length !== undoByTarget.size ||
							currentSnapshot.records.some(
								(r) =>
									r.kind === "undo" &&
									r.status === "committed" &&
									expectedTargetIds.has(r.targetMutationId),
							) ||
							!paths.every((item) =>
								updateRecordMatchesState(item.target, item.path, "after"),
							)
						)
							throw new Error(
								`UPDATE_RECOVERY_REQUIRED: undo batch ${batchId} has an incomplete journal record set; preserve the journal and backups for manual inspection.`,
							);
						publishUpdateRecords(
							projectRoot,
							activeUndos.map((row) => ({
								...row,
								status: "rolled_back" as const,
							})),
						);
					},
				);
				continue;
			}
			const completeUndoRecords = [...undoByTarget.values()];
			const planned = completeUndoRecords.map((undo) => {
				const target = currentSnapshot.records.find(
					(record) =>
						record.kind === "update" && record.id === undo.targetMutationId,
				);
				if (target?.kind !== "update")
					throw new Error(
						`UPDATE_RECOVERY_REQUIRED: undo batch ${batchId} has no matching update record; preserve the journal and backups for manual inspection.`,
					);
				const resolved = resolveProjectWritePath(
					projectRoot,
					target.sourcePath,
				);
				if (!resolved.ok)
					throw new Error(
						`UPDATE_RECOVERY_REQUIRED: undo batch ${batchId} target path is unsafe; preserve the journal and backups for manual inspection.`,
					);
				return {
					undo,
					target: target as MutationRecord & { kind: "update" },
					absolutePath: resolved.value.path,
				};
			});
			withResourceLocks(
				projectRoot,
				planned.map((entry) => entry.absolutePath),
				() => {
					for (const entry of planned)
						assertReplacementMetadata(entry.absolutePath);
					const states = planned.map((entry) => ({
						...entry,
						before: updateRecordMatchesState(
							entry.target,
							entry.absolutePath,
							"before",
						),
						after: updateRecordMatchesState(
							entry.target,
							entry.absolutePath,
							"after",
						),
					}));
					if (states.some((entry) => !entry.before && !entry.after))
						throw new Error(
							`UPDATE_RECOVERY_REQUIRED: undo batch ${batchId} has target drift; preserve the journal and backups, compare targets with recorded digests, then retry rollback.`,
						);
					// A prior process can exit after rename but before its directory sync.
					// Include targets whose terminal rows were already present.
					for (const entry of states)
						if (existsSync(entry.absolutePath))
							syncFileDurably(entry.absolutePath);
					syncParentEntries(
						projectRoot,
						states.map((entry) => entry.absolutePath),
					);
					const allBefore = states.every((entry) => entry.before);
					const allAfter = states.every((entry) => entry.after);
					assertTerminalOutcome(
						currentSnapshot.records,
						completeUndoRecords,
						allBefore,
						allAfter,
					);
					if (allAfter) {
						publishUpdateRecords(
							projectRoot,
							activeUndos.map((record) => ({
								...record,
								status: "rolled_back" as const,
							})),
						);
						return;
					}
					if (!allBefore) {
						const restoreTargets = states.filter((entry) => !entry.before);
						const backups = restoreTargets.map((entry) => ({
							...entry,
							backup: readValidatedUpdateBackup(
								projectRoot,
								entry.target,
								"recovery",
							),
						}));
						for (const entry of backups)
							restoreUpdateRecordBefore(
								entry.absolutePath,
								entry.target,
								entry.backup,
							);
					}
					publishUpdateRecords(
						projectRoot,
						activeUndos.map((record) => ({
							...record,
							status: "committed" as const,
						})),
					);
				},
			);
		}
	});
	return recoveredBatchId;
}

function rollbackUpdateBatch(
	projectRoot: string,
	batchId: string,
	reason: string,
	runtime: UpdateApplyRuntime = {},
): UpdateRollbackResult {
	return withSessionLock(projectRoot, "__scaffold-update__", () => {
		recoverInterruptedUpdateBatches(projectRoot, batchId);
		return withMutationJournalLock(projectRoot, () => {
			const records = loadMutationJournal(projectRoot);
			const updates = records.filter(
				(record) =>
					record.kind === "update" &&
					record.status === "committed" &&
					record.batchId === batchId,
			) as CommittedUpdateRecord[];
			if (updates.length === 0)
				return {
					status: "blocked",
					batchId,
					message: `update-batch-not-found:${batchId}`,
				};
			const undone = new Set(
				records
					.filter(
						(record) => record.kind === "undo" && record.status === "committed",
					)
					.map((record) =>
						record.kind === "undo" ? record.targetMutationId : "",
					),
			);
			if (updates.every((record) => undone.has(record.id)))
				return {
					status: "blocked",
					batchId,
					message: `already-rolled-back:${batchId}`,
				};
			const planned = updates.map((record) => {
				const path = resolveProjectWritePath(projectRoot, record.sourcePath);
				if (!path.ok) throw new Error(path.error);
				return {
					record,
					absolutePath: path.value.path,
				};
			});
			return withResourceLocks(
				projectRoot,
				planned.map((entry) => entry.absolutePath),
				() => {
					runtime.beforeRollbackLockedValidation?.();
					checkedUpdateJournal(projectRoot);
					for (const entry of planned)
						assertReplacementMetadata(entry.absolutePath);
					const resolved = planned.map((entry) => {
						if (
							!updateRecordMatchesState(
								entry.record as MutationRecord & { kind: "update" },
								entry.absolutePath,
								"after",
							)
						)
							throw new Error(`rollback-drift:${entry.record.sourcePath}`);
						let backup: ValidatedUpdateBackup | null = null;
						if (entry.record.beforeExisted) {
							backup = readValidatedUpdateBackup(
								projectRoot,
								entry.record as MutationRecord & { kind: "update" },
								"rollback",
							);
						}
						return { ...entry, backup };
					});
					const snapshots = resolved.map((entry) => {
						const existed = existsSync(entry.absolutePath);
						const mode = existed
							? statSync(entry.absolutePath).mode & 0o7777
							: null;
						const snapshotPath = existed
							? makeBackupPath(
									projectRoot,
									createMutationId(),
									`${entry.record.sourcePath}.rollback-current`,
								)
							: null;
						if (snapshotPath)
							cpSync(entry.absolutePath, snapshotPath, { recursive: true });
						return { ...entry, mode, snapshotPath };
					});
					const undoRecords = resolved.map(({ record }) => ({
						id: createMutationId(),
						ts: new Date().toISOString(),
						kind: "undo" as const,
						status: "prepared" as const,
						dryRun: false,
						session: record.session,
						taskId: record.taskId,
						reason,
						targetMutationId: record.id,
						sourcePath: record.sourcePath,
						destinationPath: record.sourcePath,
						beforeHash: record.afterHash ?? null,
						afterHash: record.beforeHash ?? null,
						beforeDigest: record.afterDigest ?? record.afterHash ?? null,
						afterDigest: record.beforeDigest ?? record.beforeHash ?? null,
						beforeMode: record.afterMode ?? null,
						afterMode: record.beforeMode ?? null,
						source: "afol-update" as const,
						batchId,
					}));
					publishUpdateRecords(projectRoot, undoRecords);
					let changed = 0;
					try {
						for (const entry of resolved) {
							restoreUpdateRecordBefore(
								entry.absolutePath,
								entry.record as MutationRecord & { kind: "update" },
								entry.backup,
								false,
							);
							// Include a successful rename or removal even when its directory
							// sync fails. A refused write has nothing to compensate.
							changed++;
							syncDirectoryDurablyIfSupported(dirname(entry.absolutePath));
						}
						if (runtime.failBeforeJournalAppend)
							throw new Error(
								"Injected update rollback failure before journal append",
							);
						publishUpdateRecords(
							projectRoot,
							undoRecords.map((record) => ({
								...record,
								status: "committed" as const,
							})),
						);
					} catch (error) {
						if (error instanceof PublishedJournalSyncError) throw error;
						for (const snapshot of snapshots.slice(0, changed).reverse()) {
							const { absolutePath, snapshotPath, record, mode } = snapshot;
							assertReplacementMetadata(absolutePath);
							if (!snapshotPath) {
								rmSync(absolutePath, { force: true });
								syncDirectoryDurablyIfSupported(dirname(absolutePath));
								continue;
							}
							const bytes = readFileSync(snapshotPath);
							if (
								normalizeHash(bytes) !==
								(record.afterDigest ?? record.afterHash)
							)
								throw new Error(`rollback-snapshot-drift:${record.sourcePath}`);
							writeAtomically(
								absolutePath,
								record.sourcePath,
								record.id,
								bytes,
								mode,
							);
						}
						try {
							if (runtime.failBeforeRollbackJournalAppend) {
								throw new Error(
									"Injected update rollback journal append failure",
								);
							}
							publishUpdateRecords(
								projectRoot,
								undoRecords.map((record) => ({
									...record,
									status: "rolled_back" as const,
								})),
							);
						} catch (journalError) {
							throw new Error(
								`INTEGRITY_ERROR: update rollback (batch ${batchId}) restored files on disk but rollback journal write failed: ${(journalError as Error).message}. Original error: ${(error as Error).message}`,
							);
						}
						throw error;
					}
					return { status: "rolled-back", batchId };
				},
			);
		});
	});
}

export async function runUpdateCommand(
	args: string[],
	projectRoot: string = process.cwd(),
	io: CommandIo = DEFAULT_IO,
	runtime: UpdateApplyRuntime = {},
	ctx: OperationContext = defaultOperationContext(),
): Promise<number> {
	try {
		const [rawCommand, ...rest] = args;
		const command = normalizeSubcommand(rawCommand);
		const parsedArgs = parseUpdateArgs(
			rawCommand?.startsWith("-") ? args : rest,
		);
		if (parsedArgs.allowUnboundContext) {
			requireAllowedUnboundContext();
		}
		if (command === "rollback") {
			if (requiresApproval(ctx))
				throw new Error(
					"Real update rollback requires local interactive approval.",
				);
			if (!parsedArgs.batchId)
				throw new Error("update rollback requires --batch-id");
			if (!parsedArgs.reason.trim())
				throw new Error("update rollback requires --reason");
			if (parsedArgs.dryRun) {
				const preview = { status: "dry-run", batchId: parsedArgs.batchId };
				if (parsedArgs.json)
					io.stdout(
						stringifyEnvelope(resultEnvelope(preview, "update.rollback", 0)),
					);
				else io.stdout(`update rollback dry-run: ${parsedArgs.batchId}`);
				return 0;
			}
			const rollbackRuntime = validateMutationRuntime({
				cliRoot: runtime.cliRoot,
				invocationPath: runtime.invocationPath,
				operation: "update rollback",
			});
			if (!rollbackRuntime.ok) throw new Error(rollbackRuntime.message);
			let rollback: UpdateRollbackResult;
			try {
				rollback = await withExternalPathLock(projectRoot, async () =>
					rollbackUpdateBatch(
						projectRoot,
						parsedArgs.batchId as string,
						parsedArgs.reason,
						runtime,
					),
				);
			} catch (error) {
				const message = (error as Error).message;
				if (!message.startsWith("rollback-")) throw error;
				rollback = { status: "blocked", batchId: parsedArgs.batchId, message };
			}
			const exitCode = rollback.status === "blocked" ? 4 : 0;
			if (parsedArgs.json)
				io.stdout(
					stringifyEnvelope(
						resultEnvelope(rollback, "update.rollback", exitCode),
					),
				);
			else
				io.stdout(
					`update rollback ${rollback.status}: ${rollback.batchId}${rollback.message ? ` ${rollback.message}` : ""}`,
				);
			return exitCode;
		}
		const result = checkTemplateUpdate(
			projectRoot,
			runtime.removedTemplatePaths,
		);
		const writableOperations = result.operations.filter(isWritableOperation);
		const conflictCount = result.operations.filter(
			(operation) => operation.kind === "conflict",
		).length;

		if (command === "apply") {
			if (!result.hasSource) {
				if (parsedArgs.json) {
					writeJsonResult(
						io,
						`update.${command}`,
						result,
						1,
						parsedArgs.verbose,
					);
				} else {
					io.stdout(
						formatUpdateCheck(result, command, {
							verbose: parsedArgs.verbose,
							projectRoot,
						}).trimEnd(),
					);
				}
				return 1;
			}
			// An interrupted batch can leave newer metadata alongside earlier content.
			// Only a real, authorized apply may reconcile it before the locked replan.
			if (
				conflictCount > 0 &&
				(parsedArgs.dryRun || !hasPendingUpdateRecovery(projectRoot))
			) {
				if (parsedArgs.json) {
					writeJsonResult(io, "update.apply", result, 4, parsedArgs.verbose);
				} else {
					io.stdout(
						formatUpdateCheck(result, "apply", {
							verbose: parsedArgs.verbose,
							projectRoot,
						}).trimEnd(),
					);
				}
				return 4;
			}
			if (parsedArgs.dryRun) {
				if (parsedArgs.json) {
					writeJsonResult(io, "update.apply", result, 0, parsedArgs.verbose);
				} else {
					io.stdout(
						formatUpdateCheck(result, "apply", {
							verbose: parsedArgs.verbose,
							projectRoot,
						}).trimEnd(),
					);
				}
				return 0;
			}
			if (writableOperations.length > 0) {
				if (requiresApproval(ctx)) {
					throw new Error(
						"Real update apply requires local interactive approval.",
					);
				}
				requireApplyContext(
					parsedArgs,
					parsedArgs.allowUnboundContext,
					projectRoot,
				);
				if (!parsedArgs.allowUnboundContext) {
					assertTaskInProgress(
						projectRoot,
						parsedArgs.session,
						parsedArgs.taskId,
					);
				}
				const runtimeValidation = validateMutationRuntime({
					cliRoot: runtime.cliRoot,
					invocationPath: runtime.invocationPath,
					operation: "update apply",
				});
				if (!runtimeValidation.ok) {
					throw new Error(runtimeValidation.message);
				}
			}
			// Refuse an unsupported journal before creating the first lock directory.
			// Publication rechecks it under the journal lock.
			if (writableOperations.length > 0) checkedUpdateJournal(projectRoot);
			const assertLockedWriteAllowed = (): void => {
				if (requiresApproval(ctx)) {
					throw new Error(
						"Real update apply requires local interactive approval.",
					);
				}
				requireApplyContext(
					parsedArgs,
					parsedArgs.allowUnboundContext,
					projectRoot,
				);
				if (parsedArgs.allowUnboundContext) requireAllowedUnboundContext();
				else
					assertTaskInProgress(
						projectRoot,
						parsedArgs.session,
						parsedArgs.taskId,
					);
				const validation = validateMutationRuntime({
					cliRoot: runtime.cliRoot,
					invocationPath: runtime.invocationPath,
					operation: "update apply",
				});
				if (!validation.ok) throw new Error(validation.message);
			};
			const applied = await withExternalPathLock(projectRoot, async () =>
				applyUpdateOperations(
					projectRoot,
					parsedArgs,
					runtime,
					assertLockedWriteAllowed,
				),
			);
			// A successful apply writes mutation metadata that staleness checks
			// track; rebuild the indexes once so strict validation passes right
			// after the upgrade. A rebuild failure must not undo the apply.
			let localStateIndexOk = true;
			try {
				if (runtime.failLocalStateIndexRebuild) {
					throw new Error("Injected update local-state index rebuild failure");
				}
				rebuildWorkBenchIndex(projectRoot);
				rebuildProjectIndexes(projectRoot);
			} catch {
				localStateIndexOk = false;
			}
			const localStateIndexLine = localStateIndexOk
				? "local_state_index: ok"
				: "local_state_index: failed; next: run afol local-state rebuild";
			if (parsedArgs.json) {
				io.stdout(
					stringifyEnvelope(
						resultEnvelope(
							{
								...jsonResultData(applied.result, parsedArgs.verbose),
								batch_id: applied.batchId,
								local_state_index: localStateIndexOk ? "ok" : "failed",
							},
							"update.apply",
							0,
						),
					),
				);
				if (!localStateIndexOk) io.stderr(localStateIndexLine);
			} else {
				io.stdout(
					`${formatUpdateCheck(applied.result, command, {
						verbose: parsedArgs.verbose,
					}).trimEnd()}\nbatch_id: ${applied.batchId ?? "none"}\n${localStateIndexLine}`,
				);
			}
			return 0;
		}

		if (parsedArgs.json) {
			io.stdout(
				stringifyEnvelope(
					resultEnvelope(
						jsonResultData(result, parsedArgs.verbose),
						`update.${command}`,
						result.hasSource ? 0 : 1,
					),
				),
			);
		} else {
			io.stdout(
				formatUpdateCheck(result, command, {
					verbose: parsedArgs.verbose,
				}).trimEnd(),
			);
		}
		return result.hasSource ? 0 : 1;
	} catch (error) {
		const message = (error as Error).message;
		if (args.includes("--json") || args.includes("-j")) {
			io.stdout(
				stringifyEnvelope(
					envelopeErr("UPDATE_ERROR", message, {
						action: "update",
						exitCode: 2,
					}),
				),
			);
		} else io.stderr(message);
		return 2;
	}
}
