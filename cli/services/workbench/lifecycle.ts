import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import type { OperationContext } from "../../core/operation-context";
import {
	appendEventLedgerRecords,
	appendValidatedEventLedgerRecords,
	assertValidEventLedger,
	type DurableJsonlIo,
	readEventLedgerRecords,
} from "../events/ledger";
import { appendTelemetryEvent, firstToken } from "../events/telemetry";
import { ingestObservationsForSession } from "../evolution/observation-ingest";
import { resolveEvolutionConfig } from "../evolution/runtime-config";
import {
	buildGovernanceFrontmatter,
	recordPendingSpecForSession,
} from "../governance/pending-specs";
import {
	beginHotPathMeasurement,
	countHotPathOperation,
} from "../hot-path/instrumentation";
import { atomicWriteText } from "../io/atomic";
import {
	assertCreationDirectory,
	assertReplacementMetadata,
} from "../io/replacement-metadata";
import { withSessionLock } from "../io/session-lock";
import { appendWorkbenchEvent } from "../local-state/workbench-events";
import type {
	StateBoardTableColumns,
	WorkbenchTaskFileIntent,
} from "../local-state/workbench-index";
import {
	appendEventsAndRebuildWorkBenchIndex,
	parseCanonicalStateBoardTasks,
	parseTaskFileClaims,
	rebuildWorkBenchIndex,
	validateWorkBenchIndex,
} from "../local-state/workbench-index";
import { admitsEvidenceTransitionIssue } from "../project/evidence-transition-admission";
import {
	admitsLegacyEvidenceIssue,
	validLegacyEvidenceBaseline,
} from "../project/legacy-evidence-baseline";
import { readProjectConfig, resolveProjectPaths } from "../project/paths";
import { resolveProjectPath } from "../project/root";
import {
	CLOSE_LOCAL_STATE_REPAIR_COMMAND,
	captureCloseLocalStateIndexPresence,
	refreshCloseLocalStateIndexes,
} from "./close-local-state";
import {
	canonicalizeLogSummary,
	closeMarkdownText,
	readLogSummary,
	renderCloseReport,
} from "./close-report";
import {
	carriedContinuationSession,
	carryOpenMetadata,
	carryOpenTransitionChain,
} from "./continuation";
import {
	captureEvidenceWorktree,
	evaluateCloseEvidenceFreshness,
	type TaskEvidenceFreshness,
} from "./evidence-freshness";
import { buildNextStepLines, listLiveSessions } from "./next-step";
import { readArchivedSessionState } from "./session-archive-state";
import {
	isSessionClosed,
	parseTaskDocument,
	readTaskLifecycleState,
	scalarValue,
} from "./session-lifecycle-state";
import { loadEvidenceEntries, sessionPaths } from "./session-reader";
import { captureStartSnapshot, START_SNAPSHOT_FILE } from "./start-snapshot";
import {
	assertTaskIntentReadable,
	normalizeTaskIntentPaths,
	readTaskIntentBlock,
	replaceTaskIntentBlock,
	TaskIntentError,
	type TaskIntentState,
	validateTaskIntentOwner,
} from "./task-intent";
import type { EvidenceEntry, EvidenceProvenance, TaskState } from "./types";

export type { SessionLifecycleState } from "./session-lifecycle-state";
export { sessionLifecycleState } from "./session-lifecycle-state";

function sessionNotFoundError(
	root: string,
	_session: string,
	sessionDir: string,
): Error {
	const live = listLiveSessions(root);
	if (live.length > 0) {
		const lines = buildNextStepLines(root, {
			command: "start",
			session: live[0] as string,
		});
		return new Error(
			`Session folder not found: ${sessionDir}. Live sessions: ${live.join(", ")}.\n${lines.join("\n")}`,
		);
	}
	return new Error(
		`Session folder not found: ${sessionDir}. No live session exists yet.\nnext: afol new "<put your theme here>" -t "T-01 <put your task here>" --no-spec-required --reason "<put your reason here>"`,
	);
}

export { isSessionClosed };

import {
	appendVerificationRunStart,
	appendVerificationRunStep,
	appendVerificationRunTerminal,
	latestRunForTask,
	nextVerificationAttempt,
	readVerificationRunLedger,
	reconcileVerificationEvidenceOrphans,
	runHasCompletePassedSteps,
	stepsForRun,
	terminalForRun,
	type VerificationRunStartRecord,
	type VerificationRunStatus,
	verificationCommandDigest,
	verificationRunAuthorizes,
} from "./verification-runs";
import {
	assertArtifactCurrent,
	type CompletionPolicy,
	completionPolicyFromNotes,
	declaredEvidenceCompletionCommand,
	evidenceCompletionAuthorization,
	evidenceCompletionStatus,
	evidenceResultIsFailure,
	isBlockingVerifyIssue,
	isNoopExecutionCommand,
	type VerifyIssue,
	verifyWorkbenchTasks,
} from "./verify";

const BLOCKING_STATES = new Set([
	"pending",
	"in_progress",
	"implemented_untested",
	"tested_needs_spec_validation",
	"problem",
]);
export const NEW_SESSION_LOCK_SESSION = "__workbench-new-session__";

export type WorkbenchTaskRef = {
	session: string;
	taskId: string;
};

export class DoneEvidenceAuthorizationError extends Error {
	readonly evidenceId?: string;
	readonly evidenceProvenance?: string;
	readonly evidenceExitCode?: number;
	readonly evidenceRejection: string;
	readonly recoveryCommand: string;

	constructor(input: {
		taskId: string;
		session: string;
		evidenceId?: string;
		evidenceProvenance?: string;
		evidenceExitCode?: number;
		evidenceRejection: string;
		evidenceReason: string;
	}) {
		const recoveryCommand = declaredEvidenceCompletionCommand(
			input.session,
			input.taskId,
		);
		super(
			`Task ${input.taskId} requires passed evidence observed with exit_code 0: ${input.evidenceReason}.
next: ${recoveryCommand}`,
		);
		this.name = "DoneEvidenceAuthorizationError";
		if (input.evidenceId) this.evidenceId = input.evidenceId;
		if (input.evidenceProvenance)
			this.evidenceProvenance = input.evidenceProvenance;
		if (input.evidenceExitCode !== undefined)
			this.evidenceExitCode = input.evidenceExitCode;
		this.evidenceRejection = input.evidenceRejection;
		this.recoveryCommand = recoveryCommand;
	}
}

export type RecordEvidenceInput = WorkbenchTaskRef & {
	command: string;
	result: string;
	/** Verification wall-clock duration; stored as duration_ms on evidence. */
	durationMs?: number;
	/** Files the check depends on that were created/changed inside this task. */
	checkChangedInTask?: readonly { path: string; kind: string }[];
	/**
	 * How an observed verification failed (timeout, command not found, ...).
	 * Never output text — output can carry secrets and stays out of evidence.
	 */
	failureClass?: string;
	exitCode?: number;
	signal?: string;
	artifact?: string;
	note?: string;
	warnings?: string[];
	provenance?: EvidenceProvenance;
	approvalContext?: OperationContext;
	verification?: {
		runId: string;
		taskAttempt: number;
		verificationAttempt: number;
		stepIndex: number;
		stepCount: number;
		status: VerificationRunStatus;
		durationMs: number;
	};
};

export type { EvidenceEntry, EvidenceProvenance, TaskState } from "./types";

const SENSITIVE_COMMAND_KEYS = new Set([
	"TOKEN",
	"PASSWORD",
	"PASSWD",
	"SECRET",
	"API_KEY",
	"ACCESS_KEY",
	"PRIVATE_KEY",
	"DATABASE_URL",
	"DB_URL",
	"REDIS_URL",
	"MONGO_URL",
	"MONGODB_URI",
	"CONNECTION_STRING",
	"DSN",
	"AUTHORIZATION",
]);
const GITHUB_TOKEN_PREFIXES = [
	"ghp_",
	"gho_",
	"ghu_",
	"ghs_",
	"ghr_",
	"github_pat_",
] as const;
const GITHUB_TOKEN_RE = new RegExp(
	`\\b(?:${GITHUB_TOKEN_PREFIXES.map(
		(prefix) => `${prefix}[A-Za-z0-9_]{20,}`,
	).join("|")})\\b`,
	"g",
);

function sensitiveAssignmentKey(key: string): boolean {
	const normalized = key
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replaceAll("-", "_")
		.toUpperCase();
	return [...SENSITIVE_COMMAND_KEYS].some(
		(classifier) =>
			normalized === classifier || normalized.endsWith(`_${classifier}`),
	);
}

function sensitiveLongOption(option: string): boolean {
	const normalized = option.slice(2).replaceAll("-", "_").toUpperCase();
	return SENSITIVE_COMMAND_KEYS.has(normalized);
}

/** Redact credential-shaped values before any evidence field is persisted. */
export function sanitizeEvidenceText(value: string): string {
	let sanitized = value.replace(
		/(^|\s)([A-Za-z_][A-Za-z0-9_]*)(=)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]*)/g,
		(match, prefix: string, key: string) =>
			sensitiveAssignmentKey(key) ? `${prefix}${key}=[REDACTED]` : match,
	);
	sanitized = sanitized.replace(
		/"(Authorization\s*:\s*[A-Za-z][A-Za-z0-9_-]*\s+)(?:\\.|[^"\\])*"/gi,
		(_match: string, header: string) => `"${header}[REDACTED]"`,
	);
	sanitized = sanitized.replace(
		/'(Authorization\s*:\s*[A-Za-z][A-Za-z0-9_-]*\s+)(?:\\.|[^'\\])*'/gi,
		(_match: string, header: string) => `'${header}[REDACTED]'`,
	);
	sanitized = sanitized.replace(
		/(\bAuthorization\s*:\s*(?:[A-Za-z][A-Za-z0-9_-]*\s+)?)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
		"$1[REDACTED]",
	);
	sanitized = sanitized.replace(
		/(^|[\s{,;])(?:(['"])([A-Za-z_][A-Za-z0-9_-]*)\2|([A-Za-z_][A-Za-z0-9_-]*))(\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,}\]]+)/g,
		(
			match: string,
			prefix: string,
			quote: string | undefined,
			quotedKey: string | undefined,
			unquotedKey: string | undefined,
			separator: string,
		) => {
			const key = quotedKey ?? unquotedKey;
			if (!key || !sensitiveAssignmentKey(key)) return match;
			const keyQuote = quote ?? "";
			return `${prefix}${keyQuote}${key}${keyQuote}${separator}[REDACTED]`;
		},
	);
	sanitized = sanitized.replace(/\bcurl\b[^\r\n;|&]*/g, (curlCommand) =>
		curlCommand
			.replace(
				/(^|[ \t])(-u)(=|[ \t]+)?("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]+)/g,
				(_match, prefix: string, option: string, separator = "") =>
					`${prefix}${option}${separator}[REDACTED]`,
			)
			.replace(
				/(^|[ \t])(--user)(=|[ \t]+)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]+)/g,
				(_match, prefix: string, option: string, separator: string) =>
					`${prefix}${option}${separator}[REDACTED]`,
			),
	);
	sanitized = sanitized.replace(
		/(^|\s)(--[A-Za-z0-9-]+)(=|\s+)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s]+)/g,
		(match, prefix: string, option: string, separator: string) =>
			sensitiveLongOption(option)
				? `${prefix}${option}${separator}[REDACTED]`
				: match,
	);
	sanitized = sanitized.replace(
		/((?:api[_ -]?key|access[_ -]?token|authorization|password|secret|token)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
		(
			match: string,
			prefix: string,
			_value: string,
			offset: number,
			whole: string,
		) => {
			const key = prefix
				.replace(/\s*[:=]\s*$/, "")
				.trim()
				.toLowerCase();
			if (
				key === "authorization" &&
				/^\s+\[REDACTED\]/.test(whole.slice(offset + match.length))
			) {
				return match;
			}
			return `${prefix}[REDACTED]`;
		},
	);
	sanitized = sanitized.replace(
		/(\b(?:bearer|basic|digest)\s+)[^\s,;}"']+/gi,
		"$1[REDACTED]",
	);
	sanitized = sanitized.replace(
		/([?&](?:api[_-]?key|access[_-]?token|authorization|password|secret|token)=)[^&#\s]+/gi,
		"$1[REDACTED]",
	);
	sanitized = sanitized.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]");
	sanitized = sanitized.replace(GITHUB_TOKEN_RE, "[REDACTED]");
	sanitized = sanitized.replace(
		/([A-Za-z][A-Za-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/g,
		"$1[REDACTED]$3",
	);
	return sanitized;
}

/** Compatibility name for command-only callers. */
export function sanitizeEvidenceCommand(command: string): string {
	return sanitizeEvidenceText(command);
}

export type NewWorkstreamMetadata = {
	continuationOf?: string;
	carryOpenTasks?: string[];
	intent?: string;
	featureId?: string;
	parentSpec?: string;
	noSpecRequiredReason?: string;
	pendingSpecReason?: string;
	task?: string;
	tasks?: string[];
	forceDuplicate?: boolean;
	startImmediately?: boolean;
};

export type CloseSessionOptions = {
	allowNoReport?: boolean;
	carryOpen?: boolean;
	discard?: boolean;
	onContinuationCreated?: (session: string) => void;
	onContinuationRollback?: () => void;
	reason?: string;
	summary?: string;
	/**
	 * When set, strict verification waives issues that are admitted by the
	 * legacy evidence compatibility baseline (pre-cutoff sessions whose
	 * evidence debt was explicitly admitted). Only consulted for open
	 * sessions; the strict path is unchanged when the option is absent.
	 */
	admitLegacyBaseline?: boolean;
	/**
	 * Dedicated transition-admit route: waive only the current hash-bound
	 * post-cutoff no-op debt while closing. Normal close never sets this.
	 */
	admitTransitionAdmission?: boolean;
};

export type CloseSessionReport = {
	status: "created" | "existing" | "waived" | "missing";
	path: string | null;
	summary_source: "flag" | "log" | "state" | "waiver";
};

export type CloseSessionResult = string[] & {
	report: CloseSessionReport;
	continuation?: string;
	evidence_freshness?: "fresh" | "stale" | "unknown";
	evidence_freshness_reason?: string;
};

export type LifecycleAuxiliaryRuntime = {
	beforeAuxiliary?: (label: string) => void;
	eventLedgerIo?: DurableJsonlIo;
	fencingCheck?: () => void;
	afterActiveSessionWrite?: (session: string) => void;
	deferNewSessionAuxiliary?: boolean;
	/**
	 * Inject a deterministic observer seam for testing.
	 * When set, the observer calls this function instead of running
	 * ingestObservationsForSession.  The seam must return a result
	 * with the same shape as IngestObservationsResult or throw.
	 */
	observerSeam?: (input: {
		root: string;
		projectId: string;
		session: string;
		mode: "full" | "production-day";
	}) => {
		appended: number;
		duplicates: number;
		skipped: number;
		warnings: string[];
		observation_ids: string[];
	};
};

type InternalLifecycleAuxiliaryRuntime = LifecycleAuxiliaryRuntime & {
	deferLocalStateRefresh?: boolean;
	skipDefaultTelemetry?: boolean;
	deferredEventRecords?: Record<string, unknown>[];
	completeObservedTransitionChain?: boolean;
	sessionMutationValidated?: boolean;
	authorizingEvidence?: EvidenceEntry;
};

export const EVOLUTION_PROJECTION_MISMATCH_MARKER =
	"projection differs from canonical production-day journal";

export const EVOLUTION_PROJECTION_REPAIR_COMMAND = "afol evolve repair --json";

export const EVOLUTION_PROJECTION_CLOSE_WARNING = `close is safe; session observations not recorded in evolution: db projection differs from journal; owner runs in own terminal: ${EVOLUTION_PROJECTION_REPAIR_COMMAND}`;

export function evolutionProjectionRepairFields(warnings: readonly string[]): {
	close_safe: true;
	not_recorded: string;
	owner_command: string;
} | null {
	if (!warnings.includes(EVOLUTION_PROJECTION_CLOSE_WARNING)) return null;
	return {
		close_safe: true,
		not_recorded: "session observations in evolution",
		owner_command: EVOLUTION_PROJECTION_REPAIR_COMMAND,
	};
}

function observeCompletedSession(
	root: string,
	session: string,
	runtime: LifecycleAuxiliaryRuntime = {},
	mode: "full" | "production-day" = "full",
): string[] {
	try {
		const config = resolveEvolutionConfig(readProjectConfig(root));
		const autonomy = config.settings.autonomy;
		const autoObserve =
			autonomy !== null &&
			typeof autonomy === "object" &&
			!Array.isArray(autonomy) &&
			(autonomy as Record<string, unknown>).auto_observe === true;
		if (
			!config.configured ||
			!config.enabled ||
			!config.projectId ||
			!autoObserve
		) {
			return [];
		}
		const result = runtime.observerSeam
			? runtime.observerSeam({
					root,
					projectId: config.projectId,
					session,
					mode,
				})
			: ingestObservationsForSession({
					root,
					projectId: config.projectId,
					session,
					mode,
				});
		return result.warnings;
	} catch (error) {
		const message = (error as Error).message;
		if (message.includes(EVOLUTION_PROJECTION_MISMATCH_MARKER)) {
			return [EVOLUTION_PROJECTION_CLOSE_WARNING];
		}
		return [
			`observer ${mode === "production-day" ? "production-day allocation" : "observation ingest"} failed after durable commit: ${message}`,
		];
	}
}

export type TimelineEntryResult = {
	logPath: string;
	message: string;
};

export type NewWorkstreamResult = {
	session: string;
	sessionDir: string;
	planPath: string;
	taskPath: string;
	logPath: string;
	evidencePath: string;
	activeSessionPath: string;
	warnings: string[];
};

export type TaskRow = {
	line: string;
	taskId: string;
	state: string;
	owner: string;
	notes: string;
	attempt: number;
};

type IndexedTaskRow = TaskRow & {
	lineNumber: number;
	cells: string[];
	columns: StateBoardTableColumns;
};

const TASK_STATE_TRANSITIONS: Readonly<
	Record<TaskState, readonly TaskState[]>
> = {
	pending: ["in_progress", "moved"],
	in_progress: ["implemented_untested", "problem", "moved"],
	implemented_untested: ["tested_needs_spec_validation", "problem"],
	tested_needs_spec_validation: ["done", "problem"],
	problem: ["in_progress", "moved"],
	done: [],
	moved: [],
};

function isTaskState(value: string): value is TaskState {
	return value in TASK_STATE_TRANSITIONS;
}

function sanitizeTheme(theme: string): string {
	const cleaned = theme
		.trim()
		.toLowerCase()
		.replaceAll("_", "-")
		.replaceAll(" ", "-")
		.replace(/[^a-z0-9-]/g, "")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
	if (!cleaned) {
		throw new Error(
			"Theme is empty after sanitization. Use letters or numbers.",
		);
	}
	return cleaned.slice(0, 80).replace(/-$/g, "");
}

function twoDigits(value: number): string {
	return value.toString().padStart(2, "0");
}

function auxiliaryWarning(
	warnings: string[],
	label: string,
	action: () => void,
	runtime: LifecycleAuxiliaryRuntime = {},
	repairHint?: string,
): void {
	try {
		runtime.beforeAuxiliary?.(label);
		action();
	} catch (error) {
		warnings.push(
			`${label} failed after durable commit: ${(error as Error).message}${repairHint ? `; run ${repairHint}` : ""}`,
		);
	}
}

function shortSessionSuffix(): string {
	return randomBytes(2).toString("hex");
}

function buildSessionPrefix(now: Date): string {
	const year = now.getFullYear() % 100;
	const month = now.getMonth() + 1;
	const day = now.getDate();
	const hour = now.getHours();
	const minute = now.getMinutes();
	return `${twoDigits(year)}${twoDigits(month)}${twoDigits(day)}_${twoDigits(hour)}${twoDigits(minute)}`;
}

function uniqueSessionId(wbRoot: string, base: string): string {
	if (!existsSync(join(wbRoot, base))) {
		return base;
	}
	for (let i = 0; i < 32; i += 1) {
		const candidate = `${base}_${shortSessionSuffix()}`;
		if (!existsSync(join(wbRoot, candidate))) {
			return candidate;
		}
	}

	let counter = 2;
	while (true) {
		const candidate = `${base}_${twoDigits(counter)}`;
		if (!existsSync(join(wbRoot, candidate))) {
			return candidate;
		}
		counter += 1;
	}
}

function pushChecklistCloseWarnings(
	target: string[],
	verification: { issues: VerifyIssue[] },
): void {
	const open = verification.issues.filter(
		(issue) => !isBlockingVerifyIssue(issue),
	);
	if (open.length > 0) {
		target.push(
			`${open.length} open checklist item(s): ${open
				.map((issue) => issue.message)
				.join("; ")}`,
		);
	}
}

function evaluateCloseWarnings(session: string, sessionDir: string): string[] {
	const warnings: string[] = [];
	const reportPath = join(sessionDir, `${session}_report_01.md`);
	const logPath = join(sessionDir, `${session}_log_01.md`);
	if (!existsSync(reportPath)) {
		warnings.push("final report artifact is missing");
	}
	if (!existsSync(logPath)) {
		warnings.push("log artifact is missing");
		return warnings;
	}
	const logContent = readFileSync(logPath, "utf8");
	if (!/^##\s*Summary/m.test(logContent)) {
		warnings.push("log summary section is missing");
	}
	return warnings;
}

function isDuplicateDeclaredEvidence(
	existing: EvidenceEntry,
	candidate: EvidenceEntry,
): boolean {
	return (
		existing.provenance === "declared" &&
		candidate.provenance === "declared" &&
		existing.task_id === candidate.task_id &&
		existing.attempt === candidate.attempt &&
		existing.command === candidate.command &&
		existing.result === candidate.result &&
		existing.exit_code === candidate.exit_code &&
		existing.signal === candidate.signal &&
		existing.artifact === candidate.artifact &&
		existing.artifact_sha256 === candidate.artifact_sha256 &&
		existing.note === candidate.note &&
		existing.authorization_type === candidate.authorization_type &&
		existing.waiver_reason === candidate.waiver_reason &&
		existing.approved_by === candidate.approved_by &&
		existing.verification_run_id === candidate.verification_run_id &&
		existing.task_attempt === candidate.task_attempt &&
		existing.verification_attempt === candidate.verification_attempt &&
		existing.step_index === candidate.step_index &&
		existing.step_count === candidate.step_count &&
		existing.verification_status === candidate.verification_status &&
		existing.duration_ms === candidate.duration_ms &&
		existing.command_digest === candidate.command_digest
	);
}

function factualCloseSummary(
	taskRows: TaskRow[],
	evidence: EvidenceEntry[],
): string {
	let observed = 0;
	let failed = 0;
	for (const entry of evidence) {
		if (entry.provenance === "observed") observed += 1;
		if (
			evidenceResultIsFailure(entry.result) ||
			(typeof entry.exit_code === "number" && entry.exit_code !== 0)
		) {
			failed += 1;
		}
	}
	return `closed: ${taskRows.length} task${taskRows.length === 1 ? "" : "s"}; evidence: ${observed} observed, ${failed} failed`;
}

function explicitTaskSummaries(metadata?: NewWorkstreamMetadata): string[] {
	const taskList =
		metadata?.tasks
			?.map((task) => task.trim())
			.filter((task) => task.length > 0) ?? [];
	if (taskList.length > 0) {
		return taskList;
	}
	const task = metadata?.task?.trim();
	return task ? [task] : [];
}

function taskSummariesFromMetadata(metadata?: NewWorkstreamMetadata): string[] {
	const taskList = explicitTaskSummaries(metadata);
	if (taskList.length > 0) {
		return taskList;
	}
	return ["Execute requested lifecycle work."];
}

function escapeTaskNote(task: string): string {
	return task.replace(/\|/g, "/");
}

// Re-exported from session-reader for backward compat
export { sessionPaths } from "./session-reader";

function refreshWorkbenchLocalState(
	root: string,
	session?: string,
	deferredEventRecords: readonly Record<string, unknown>[] = [],
): void {
	if (session && deferredEventRecords.length > 0) {
		appendEventsAndRebuildWorkBenchIndex(root, session, deferredEventRecords);
		return;
	}
	if (session) {
		// A lifecycle mutation only changes one session. Keep its materialized
		// projection current without charging the close hot path for a global
		// derived-state refresh.
		rebuildWorkBenchIndex(root, session);
		return;
	}
	countHotPathOperation("workbench.local_state_refresh");
	rebuildWorkBenchIndex(root, session);
}

function commitDeferredEventRecords(
	root: string,
	records: readonly Record<string, unknown>[],
	io: DurableJsonlIo = {},
): void {
	if (records.length > 0) {
		appendValidatedEventLedgerRecords(root, records, io);
	}
}

const EVENT_COMMIT_RECOVERY_WARNING =
	"workbench event commit failed after durable commit; repair the event ledger, then run afol local-state rebuild.";

function commitDeferredEventRecordsWithWarning(
	warnings: string[],
	root: string,
	records: readonly Record<string, unknown>[],
	runtime: LifecycleAuxiliaryRuntime,
): void {
	try {
		runtime.beforeAuxiliary?.("workbench event commit");
		commitDeferredEventRecords(root, records, runtime.eventLedgerIo);
	} catch {
		warnings.push(EVENT_COMMIT_RECOVERY_WARNING);
	}
}

export function readActiveSession(root: string): string | null {
	const activeSessionPath = resolveProjectPaths(root).abs.activeSessionFile;
	if (!existsSync(activeSessionPath)) {
		return null;
	}
	const active = readFileSync(activeSessionPath, "utf8").trim();
	return active.length > 0 ? active : null;
}

export function assertTaskInProgress(
	root: string,
	session: string,
	taskId: string,
): void {
	withSessionLock(root, session, () => {
		assertTaskInProgressLocked(root, session, taskId);
	});
}

type TaskMutationOptions = {
	beforeMutation?: () => void;
};

export function withTaskInProgressMutation<T>(
	root: string,
	session: string,
	taskId: string,
	mutation: () => T,
	options?: TaskMutationOptions,
): T {
	return withSessionLock(root, session, () => {
		assertTaskInProgressLocked(root, session, taskId);
		options?.beforeMutation?.();
		assertTaskInProgressLocked(root, session, taskId);
		return mutation();
	});
}

function assertTaskInProgressLocked(
	root: string,
	session: string,
	taskId: string,
): void {
	const paths = sessionPaths(root, session);
	if (!existsSync(paths.sessionDir)) {
		throw sessionNotFoundError(root, session, paths.sessionDir);
	}
	const row = ensureTaskExists(paths.taskPath, session, taskId);
	if (row.state !== "in_progress") {
		throw new Error(`Task ${taskId} is ${row.state}, expected in_progress.`);
	}
}

function parseTaskRowsFromContent(
	taskPath: string,
	content: string,
): IndexedTaskRow[] {
	const lines = content.split(/\r?\n/);
	const parsed = parseCanonicalStateBoardTasks(
		basename(dirname(taskPath)),
		taskPath,
		content,
	);
	const seenTaskIds = new Set<string>();
	const rows: IndexedTaskRow[] = [];
	for (const task of parsed.tasks) {
		if (task.columns.notesColumn === null) {
			throw new Error(
				`State Board requires a Notes column for lifecycle changes in ${taskPath}`,
			);
		}
		if (seenTaskIds.has(task.task_id)) {
			throw new Error(`Duplicate task id ${task.task_id} in ${taskPath}`);
		}
		seenTaskIds.add(task.task_id);
		const line = lines[task.line - 1];
		if (line === undefined) {
			throw new Error(
				`Task ${task.task_id} has an invalid source line in ${taskPath}`,
			);
		}
		const attemptMatch = task.notes.match(/(?:^|\s)attempt=(\d+)(?=\s|$)/);
		rows.push({
			line,
			taskId: task.task_id,
			state: task.state,
			owner: task.owner,
			notes: task.notes,
			attempt: Number.parseInt(attemptMatch?.[1] ?? "0", 10),
			lineNumber: task.line,
			cells: task.cells,
			columns: task.columns,
		});
	}
	return rows;
}

export function readTaskRows(taskPath: string): IndexedTaskRow[] {
	if (!existsSync(taskPath)) {
		throw new Error(`Task file not found: ${taskPath}`);
	}
	return parseTaskRowsFromContent(taskPath, readFileSync(taskPath, "utf8"));
}

function renderTaskRow(
	row: Omit<TaskRow, "line">,
	original: IndexedTaskRow,
): string {
	const cells = [...original.cells];
	cells[original.columns.taskColumn] = row.taskId;
	cells[original.columns.stateColumn] = row.state;
	cells[original.columns.ownerColumn] = row.owner;
	if (original.columns.notesColumn !== null) {
		cells[original.columns.notesColumn] = row.notes;
	}
	return `| ${cells.join(" | ")} |`;
}

function setFrontmatterValue(
	lines: string[],
	key: string,
	value: string,
): void {
	const index = lines.findIndex((line) => scalarValue(line, key) !== undefined);
	const rendered = `${key}: ${JSON.stringify(value)}`;
	if (index >= 0) {
		lines[index] = rendered;
		return;
	}
	lines.push(rendered);
}

function markTaskMetadataClosed(
	taskPath: string,
	session: string,
	closedAt: string,
): void {
	const state = readTaskLifecycleState(taskPath, session);
	if (state.kind === "closed") {
		return;
	}
	const document = state.document;
	const lines =
		document.kind === "frontmatter"
			? [...document.lines]
			: [
					'doc_type: "workbench_task"',
					`id: ${JSON.stringify(`${session}_task_01`)}`,
					`session_id: ${JSON.stringify(session)}`,
					`created_at: ${JSON.stringify(closedAt)}`,
				];
	setFrontmatterValue(lines, "doc_type", "workbench_task");
	setFrontmatterValue(lines, "id", `${session}_task_01`);
	setFrontmatterValue(lines, "session_id", session);
	setFrontmatterValue(lines, "status", "closed");
	setFrontmatterValue(lines, "updated_at", closedAt);
	setFrontmatterValue(lines, "closed_at", closedAt);

	const newline = document.kind === "frontmatter" ? document.newline : "\n";
	const suffix =
		document.kind === "frontmatter"
			? document.suffix
			: `${newline}${document.content}`;
	atomicWriteText(
		taskPath,
		`---${newline}${lines.join(newline)}${newline}---${suffix}`,
	);
	countHotPathOperation("workbench.canonical_write");
}

function markPlanMetadataClosed(
	planPath: string,
	session: string,
	closedAt: string,
): void {
	if (!existsSync(planPath)) return;
	const content = readFileSync(planPath, "utf8");
	const document = parseTaskDocument(content, planPath);
	const lines =
		document.kind === "frontmatter"
			? [...document.lines]
			: [
					'doc_type: "workbench_plan"',
					`id: ${JSON.stringify(`${session}_plan_01`)}`,
					`session_id: ${JSON.stringify(session)}`,
					`created_at: ${JSON.stringify(closedAt)}`,
				];
	setFrontmatterValue(lines, "doc_type", "workbench_plan");
	setFrontmatterValue(lines, "id", `${session}_plan_01`);
	setFrontmatterValue(lines, "session_id", session);
	setFrontmatterValue(lines, "status", "closed");
	setFrontmatterValue(lines, "updated_at", closedAt);
	setFrontmatterValue(lines, "closed_at", closedAt);

	const newline = document.kind === "frontmatter" ? document.newline : "\n";
	const suffix =
		document.kind === "frontmatter"
			? document.suffix
			: `${newline}${document.content}`;
	atomicWriteText(
		planPath,
		`---${newline}${lines.join(newline)}${newline}---${suffix}`,
	);
	countHotPathOperation("workbench.canonical_write");
}

function sanitizeCarryOpenReason(reason: string): string {
	return sanitizeEvidenceText(reason)
		.replaceAll("|", "/")
		.replace(/\s+/g, " ")
		.trim();
}

function ensureSessionOpenForMutation(root: string, session: string): void {
	const paths = sessionPaths(root, session);
	if (!existsSync(paths.sessionDir)) {
		throw sessionNotFoundError(root, session, paths.sessionDir);
	}
	if (!existsSync(paths.taskPath)) {
		throw new Error(
			`Session ${session} is missing its canonical task file: ${paths.taskPath}`,
		);
	}
	if (readTaskLifecycleState(paths.taskPath, session).kind === "closed") {
		throw new Error(`Session ${session} is closed.`);
	}
}

function closeDiagnosticState(root: string, session: string): boolean {
	let workbench = false;
	for (const event of readEventLedgerRecords(root)) {
		workbench ||= event.type === "workbench.close" && event.session === session;
	}
	return workbench;
}

function ensureTaskExists(
	taskPath: string,
	session: string,
	taskId: string,
): TaskRow {
	const row = readTaskRows(taskPath).find((entry) => entry.taskId === taskId);
	if (!row) {
		throw new Error(`Task ${taskId} not found in ${session}.`);
	}
	return row;
}

function transitionTaskState(
	taskPath: string,
	taskId: string,
	nextState: TaskState,
	completionPolicy?: CompletionPolicy,
	notesSuffix?: string,
): void {
	transitionTaskStateChain(
		taskPath,
		taskId,
		[nextState],
		completionPolicy,
		notesSuffix,
	);
}

function transitionTaskStateChain(
	taskPath: string,
	taskId: string,
	nextStates: readonly TaskState[],
	completionPolicy?: CompletionPolicy,
	notesSuffix?: string,
): void {
	transitionTaskStateChains(taskPath, [
		{
			taskId,
			nextStates,
			...(completionPolicy ? { completionPolicy } : {}),
			...(notesSuffix ? { notesSuffix } : {}),
		},
	]);
}

function encodeTaskReason(reason: string): string {
	return encodeURIComponent(
		sanitizeEvidenceText(reason).replace(/\s+/g, " ").trim(),
	);
}

function transitionTaskStateChains(
	taskPath: string,
	changes: readonly {
		taskId: string;
		nextStates: readonly TaskState[];
		completionPolicy?: CompletionPolicy;
		notesSuffix?: string;
	}[],
): void {
	const pending = new Map(
		changes
			.filter((change) => change.nextStates.length > 0)
			.map((change) => [change.taskId, change]),
	);
	if (pending.size === 0) return;
	const content = readFileSync(taskPath, "utf8");
	const lines = content.split(/\r?\n/);
	const rowsByLine = new Map(
		parseTaskRowsFromContent(taskPath, content).map((row) => [
			row.lineNumber - 1,
			row,
		]),
	);
	const found = new Set<string>();
	const nextLines = lines.map((line, index) => {
		const parsedRow = rowsByLine.get(index);
		const change = parsedRow ? pending.get(parsedRow.taskId) : undefined;
		if (!parsedRow || !change) {
			return line;
		}
		found.add(parsedRow.taskId);
		let row = parsedRow;
		for (const nextState of change.nextStates) {
			if (!isTaskState(row.state)) {
				throw new Error(
					`Task ${parsedRow.taskId} has invalid state: ${row.state}.`,
				);
			}
			if (!TASK_STATE_TRANSITIONS[row.state].includes(nextState)) {
				throw new Error(
					`Invalid task transition for ${parsedRow.taskId}: ${row.state} -> ${nextState}.`,
				);
			}
			const nextAttempt =
				nextState === "in_progress" || nextState === "problem"
					? row.attempt + 1
					: row.attempt;
			let baseNotes = row.notes
				.replace(/(?:^|\s)attempt=\d+(?=\s|$)/g, " ")
				.trim();
			if (nextState === "in_progress") {
				baseNotes = baseNotes
					.replace(/(?:^|\s)reason=[^\s]+(?=\s|$)/g, " ")
					.trim();
			}
			const policyNotes = change.completionPolicy
				? [
						baseNotes
							.replace(
								/(?:^|\s)completion_policy=(?:execution|artifact|waiver)(?=\s|$)/g,
								" ",
							)
							.trim(),
						`completion_policy=${change.completionPolicy}`,
					]
						.filter(Boolean)
						.join(" ")
				: baseNotes;
			const notes = [policyNotes, `attempt=${nextAttempt}`]
				.filter(Boolean)
				.join(" ");
			row = {
				...row,
				state: nextState,
				notes,
				attempt: nextAttempt,
			};
		}
		if (change.notesSuffix) {
			row = {
				...row,
				notes: [row.notes, change.notesSuffix].filter(Boolean).join(" "),
			};
		}
		return renderTaskRow(row, parsedRow);
	});
	const missing = [...pending.keys()].filter((taskId) => !found.has(taskId));
	if (missing.length > 0) {
		throw new Error(`Task ${missing.join(", ")} not found in ${taskPath}`);
	}
	atomicWriteText(taskPath, `${nextLines.join("\n").replace(/\n*$/g, "")}\n`);
	countHotPathOperation("workbench.canonical_write");
}

function evidenceId(now: Date): string {
	const yyyy = now.getFullYear().toString();
	const mm = twoDigits(now.getMonth() + 1);
	const dd = twoDigits(now.getDate());
	const hh = twoDigits(now.getHours());
	const mi = twoDigits(now.getMinutes());
	const ss = twoDigits(now.getSeconds());
	const msec = now.getMilliseconds().toString().padStart(3, "0");
	return `E-${yyyy}${mm}${dd}${hh}${mi}${ss}${msec}-${randomBytes(3).toString("hex")}`;
}

// Re-exported from session-reader for backward compat
export { loadEvidenceEntries } from "./session-reader";

export function countOpenTasks(root: string, session: string): number {
	const paths = sessionPaths(root, session);
	return readTaskRows(paths.taskPath).filter((row) => row.state !== "done")
		.length;
}

export function selectSingleOpenTask(root: string, session: string): string {
	const paths = sessionPaths(root, session);
	const openRows = readTaskRows(paths.taskPath).filter(
		(row) => row.state === "pending",
	);
	if (openRows.length === 1) {
		return openRows[0]?.taskId ?? "";
	}
	if (openRows.length === 0) {
		throw new Error(
			`Missing --task-id for start; no pending tasks found in ${session}.`,
		);
	}
	const labels = openRows.map((row) => row.taskId).join(", ");
	throw new Error(
		`Missing --task-id for start; multiple pending tasks found in ${session}: ${labels}.`,
	);
}

function currentTimelineStamp(now = new Date()): string {
	return now.toISOString();
}

function insertTimelineEntry(
	content: string,
	message: string,
	now = new Date(),
): string {
	const lines = content.split("\n");
	const timelineIndex = lines.findIndex(
		(line) => line.trim() === "## Timeline",
	);

	if (timelineIndex < 0) {
		const trimmed = content.replace(/\n*$/g, "");
		return `${trimmed}${trimmed ? "\n\n" : ""}## Timeline\n\n- ${currentTimelineStamp(now)} - ${message}\n`;
	}

	let insertIndex = lines.length;
	for (let index = timelineIndex + 1; index < lines.length; index += 1) {
		if (lines[index]?.startsWith("## ")) {
			insertIndex = index;
			break;
		}
	}

	while (insertIndex > timelineIndex + 1 && lines[insertIndex - 1] === "") {
		insertIndex -= 1;
	}

	lines.splice(insertIndex, 0, `- ${currentTimelineStamp(now)} - ${message}`);
	return `${lines.join("\n").replace(/\n*$/g, "")}\n`;
}

export function newWorkstream(
	root: string,
	theme: string,
	metadata?: NewWorkstreamMetadata,
	runtime: LifecycleAuxiliaryRuntime = {},
): NewWorkstreamResult {
	return withSessionLock(root, NEW_SESSION_LOCK_SESSION, () => {
		const { wbDir: wbRoot, activeSessionFile } = resolveProjectPaths(root).abs;
		assertCreationDirectory(wbRoot);
		assertReplacementMetadata(activeSessionFile);
		mkdirSync(wbRoot, { recursive: true });

		const baseSession = `${buildSessionPrefix(new Date())}_${sanitizeTheme(
			theme,
		)}`;
		const session = uniqueSessionId(wbRoot, baseSession);
		const paths = sessionPaths(root, session);
		mkdirSync(paths.sessionDir, { recursive: true });

		const metadataLines: string[] = [];
		if (metadata?.intent) {
			metadataLines.push(`- intent: ${metadata.intent}`);
		}
		if (metadata?.featureId) {
			metadataLines.push(`- feature_id: ${metadata.featureId}`);
		}
		if (metadata?.parentSpec) {
			metadataLines.push(`- parent_spec: ${metadata.parentSpec}`);
		}
		if (metadata?.continuationOf) {
			metadataLines.push(`- continuation_of: ${metadata.continuationOf}`);
		}
		if (metadata?.carryOpenTasks?.length) {
			metadataLines.push(
				`- carry_open_tasks: ${metadata.carryOpenTasks.join(",")}`,
			);
		}
		if (metadata?.noSpecRequiredReason) {
			metadataLines.push(
				`- no_spec_required_reason: ${metadata.noSpecRequiredReason}`,
			);
		}
		for (const task of explicitTaskSummaries(metadata)) {
			metadataLines.push(`- task: ${task}`);
		}
		const metadataSection =
			metadataLines.length > 0
				? ["", "## Native command metadata", ...metadataLines]
				: [];
		const taskSummaries = taskSummariesFromMetadata(metadata);
		const planTaskLines = taskSummaries.map(
			(task, index) => `- T-${twoDigits(index + 1)}: ${task}`,
		);
		const stateBoardRows = taskSummaries.map(
			(task, index) =>
				`| T-${twoDigits(index + 1)} | pending | worker | ${escapeTaskNote(task)} |`,
		);
		const taskIds = taskSummaries.map(
			(_task, index) => `T-${twoDigits(index + 1)}`,
		);
		const createdAt = new Date().toISOString();
		const planFrontmatter = buildGovernanceFrontmatter({
			docType: "workbench_plan",
			id: `${session}_plan_01`,
			session,
			theme,
			taskIds,
			createdAt,
			...(metadata ? { metadata } : {}),
		});
		const taskFrontmatter = buildGovernanceFrontmatter({
			docType: "workbench_task",
			id: `${session}_task_01`,
			session,
			theme,
			taskIds,
			createdAt,
			...(metadata ? { metadata } : {}),
		});
		if (metadata?.continuationOf) {
			planFrontmatter.continuation_of = metadata.continuationOf;
			taskFrontmatter.continuation_of = metadata.continuationOf;
		}
		if (metadata?.carryOpenTasks?.length) {
			const carryOpenTasks = [...metadata.carryOpenTasks].sort();
			planFrontmatter.carry_open_tasks = carryOpenTasks;
			taskFrontmatter.carry_open_tasks = carryOpenTasks;
		}

		atomicWriteText(
			paths.planPath,
			[
				"---",
				...Object.entries(planFrontmatter).map(([key, value]) =>
					Array.isArray(value)
						? `${key}: ${JSON.stringify(value.join(","))}`
						: typeof value === "boolean"
							? `${key}: ${value ? "true" : "false"}`
							: `${key}: ${JSON.stringify(String(value ?? ""))}`,
				),
				"---",
				"",
				`# Plan: ${theme.trim()}`,
				"",
				"- Created by native CLI workbench lifecycle.",
				...metadataSection,
				"",
				"## Execution Plan",
				"",
				...planTaskLines,
				"- Keep edits scoped to the task and repository rules.",
				"- Record evidence before marking the task done.",
				"",
				"## Validation",
				"",
				"- Run the command named in the task or governing brief.",
				"- Capture the validation result in the evidence ledger.",
				"",
				"## Closure Criteria",
				"",
				"- Every task is marked done only after passed evidence exists.",
				"- Delivery notes identify the changed files and verification result.",
				"",
			].join("\n"),
		);
		atomicWriteText(
			paths.taskPath,
			[
				"---",
				...Object.entries(taskFrontmatter).map(([key, value]) =>
					Array.isArray(value)
						? `${key}: ${JSON.stringify(value.join(","))}`
						: typeof value === "boolean"
							? `${key}: ${value ? "true" : "false"}`
							: `${key}: ${JSON.stringify(String(value ?? ""))}`,
				),
				"---",
				"",
				`# Tasks: ${theme.trim()}`,
				"",
				"## State Board",
				"",
				"| Task | State | Owner | Notes |",
				"|------|-------|-------|-------|",
				...stateBoardRows,
				"",
			].join("\n"),
		);
		atomicWriteText(
			paths.logPath,
			[
				"# Log",
				"",
				"## Timeline",
				"",
				`- ${new Date().toISOString()} - session created ${session}`,
				"",
			].join("\n"),
		);
		atomicWriteText(paths.evidencePath, "");
		try {
			atomicWriteText(
				join(paths.sessionDir, START_SNAPSHOT_FILE),
				JSON.stringify(captureStartSnapshot(root)),
			);
		} catch {
			// no snapshot means discard will refuse conservatively; never block creation
		}
		mkdirSync(dirname(paths.activeSessionPath), { recursive: true });
		atomicWriteText(paths.activeSessionPath, `${session}\n`);
		const warnings: string[] = [];
		if (!runtime.deferNewSessionAuxiliary && runtime.afterActiveSessionWrite) {
			try {
				runtime.afterActiveSessionWrite(session);
			} catch {
				warnings.push(
					`session context binding failed after durable creation; run afol ss switch ${session} before using the implicit lifecycle path.`,
				);
			}
		}
		if (!runtime.deferNewSessionAuxiliary) {
			auxiliaryWarning(
				warnings,
				"workbench new event",
				() =>
					appendWorkbenchEvent(root, {
						type: "workbench.new",
						session,
						detail: { theme: theme.trim() },
					}),
				runtime,
			);
			auxiliaryWarning(
				warnings,
				"session-start telemetry",
				() =>
					appendTelemetryEvent(root, {
						event_type: "session_start",
						session_id: session,
						cmd_type: "new",
						outcome: "success",
					}),
				runtime,
			);
			auxiliaryWarning(
				warnings,
				"pending-spec registration",
				() =>
					recordPendingSpecForSession(root, {
						session,
						theme,
						taskIds,
						createdAt,
						...(metadata ? { metadata } : {}),
					}),
				runtime,
			);
			auxiliaryWarning(
				warnings,
				"local-state refresh",
				() => refreshWorkbenchLocalState(root, session),
				runtime,
			);
		}

		return {
			session,
			sessionDir: paths.sessionDir,
			planPath: paths.planPath,
			taskPath: paths.taskPath,
			logPath: paths.logPath,
			evidencePath: paths.evidencePath,
			activeSessionPath: paths.activeSessionPath,
			warnings,
		};
	});
}

export function startTask(
	root: string,
	input: WorkbenchTaskRef,
	runtime: LifecycleAuxiliaryRuntime = {},
): string[] {
	return startTasks(
		root,
		{ session: input.session, taskIds: [input.taskId] },
		runtime,
	);
}

export function startTasks(
	root: string,
	input: { session: string; taskIds: readonly string[] },
	runtime: LifecycleAuxiliaryRuntime = {},
): string[] {
	const finishMeasurement = beginHotPathMeasurement("start");
	const warnings = withSessionLock(root, input.session, () => {
		const paths = sessionPaths(root, input.session);
		ensureSessionOpenForMutation(root, input.session);
		const taskIds = [...new Set(input.taskIds)];
		if (taskIds.length === 0) {
			throw new Error("start requires at least one task.");
		}
		transitionTaskStateChains(
			paths.taskPath,
			taskIds.map((taskId) => ({
				taskId,
				nextStates: ["in_progress"],
			})),
		);
		const warnings: string[] = [];
		for (const taskId of taskIds) {
			auxiliaryWarning(
				warnings,
				"workbench start event",
				() =>
					appendWorkbenchEvent(
						root,
						{
							type: "workbench.start_task",
							session: input.session,
							taskId,
						},
						undefined,
						runtime.eventLedgerIo,
					),
				runtime,
			);
		}
		return warnings;
	});
	finishMeasurement(warnings.join("\n"));
	return warnings;
}

export function transitionTask(
	root: string,
	input: WorkbenchTaskRef & {
		state: TaskState;
		completionPolicy?: CompletionPolicy;
		reason?: string;
	},
	runtime: InternalLifecycleAuxiliaryRuntime = {},
): string[] {
	if (input.state === "done") {
		throw new Error(
			"Use done to enter the done state with evidence authorization.",
		);
	}
	return withSessionLock(root, input.session, () => {
		const warnings: string[] = [];
		const paths = sessionPaths(root, input.session);
		ensureSessionOpenForMutation(root, input.session);
		const reason = input.reason
			? sanitizeEvidenceText(input.reason)
			: undefined;
		const from =
			readTaskRows(paths.taskPath).find((row) => row.taskId === input.taskId)
				?.state ?? "unknown";
		runtime.fencingCheck?.();
		transitionTaskState(
			paths.taskPath,
			input.taskId,
			input.state,
			input.completionPolicy,
			reason ? `reason=${encodeTaskReason(reason)}` : undefined,
		);
		auxiliaryWarning(
			warnings,
			"workbench transition event",
			() =>
				appendWorkbenchEvent(
					root,
					{
						type: "workbench.transition_task",
						session: input.session,
						taskId: input.taskId,
						detail: {
							from,
							to: input.state,
							...(input.completionPolicy
								? { completion_policy: input.completionPolicy }
								: {}),
							...(reason ? { reason } : {}),
						},
					},
					runtime.deferredEventRecords,
				),
			runtime,
		);
		if (!runtime.deferLocalStateRefresh) {
			auxiliaryWarning(
				warnings,
				"local-state refresh",
				() => refreshWorkbenchLocalState(root, input.session),
				runtime,
			);
		}
		return warnings;
	});
}

export type TaskIntentRegistration = WorkbenchTaskRef & {
	owner?: string;
	/** Replaces the registered write paths. */
	write?: readonly string[];
	/** Replaces the registered read paths. */
	read?: readonly string[];
	clearWrite?: boolean;
	clearRead?: boolean;
	readOnly?: boolean;
};

export type TaskIntentRegistrationResult = {
	session: string;
	task_id: string;
	state: string;
	changed: boolean;
	owner: string;
	previous_owner: string;
	file_intent: WorkbenchTaskFileIntent | null;
	previous_file_intent: WorkbenchTaskFileIntent | null;
	write_paths: string[];
	read_paths: string[];
	warnings: string[];
};

const TASK_INTENT_TERMINAL_STATES = new Set(["done", "moved"]);

function assertTaskIntentRequest(input: TaskIntentRegistration): void {
	const requested =
		input.owner !== undefined ||
		input.write !== undefined ||
		input.read !== undefined ||
		input.clearWrite === true ||
		input.clearRead === true ||
		input.readOnly === true;
	if (!requested) {
		throw new TaskIntentError(
			"invalid",
			"Nothing to register: pass --owner, --write, --read, --read-only, --clear-write or --clear-read.",
		);
	}
	if (input.write !== undefined && input.clearWrite) {
		throw new TaskIntentError(
			"invalid",
			"--write already replaces registered write paths; drop --clear-write.",
		);
	}
	if (input.read !== undefined && input.clearRead) {
		throw new TaskIntentError(
			"invalid",
			"--read already replaces registered read paths; drop --clear-read.",
		);
	}
	if (input.readOnly && input.write !== undefined) {
		throw new TaskIntentError(
			"conflict",
			"--read-only contradicts --write; declare one file intent.",
		);
	}
}

function assertDisjointIntentPaths(
	root: string,
	write: readonly string[],
	read: readonly string[],
): void {
	const writeKeys = normalizeTaskIntentPaths(root, write, "--write").keys;
	for (const [key, raw] of normalizeTaskIntentPaths(root, read, "--read")
		.keys) {
		if (writeKeys.has(key)) {
			throw new TaskIntentError(
				"conflict",
				`${JSON.stringify(raw)} is registered as both read and write; write intent already covers reading it.`,
			);
		}
	}
}

/**
 * Registers a concrete owner and file intent for one open task under the same
 * session lock as lifecycle transitions, then refreshes the index. It never
 * creates, starts or reopens a task, and owners are metadata, not identities.
 */
export function registerTaskIntent(
	root: string,
	input: TaskIntentRegistration,
	runtime: LifecycleAuxiliaryRuntime = {},
): TaskIntentRegistrationResult {
	assertTaskIntentRequest(input);
	const owner =
		input.owner === undefined
			? undefined
			: validateTaskIntentOwner(input.owner);
	const write =
		input.write === undefined
			? undefined
			: normalizeTaskIntentPaths(root, input.write, "--write").paths;
	const read =
		input.read === undefined
			? undefined
			: normalizeTaskIntentPaths(root, input.read, "--read").paths;
	return withSessionLock(root, input.session, () => {
		const paths = sessionPaths(root, input.session);
		ensureSessionOpenForMutation(root, input.session);
		const content = readFileSync(paths.taskPath, "utf8");
		const rows = parseTaskRowsFromContent(paths.taskPath, content);
		const row = rows.find((entry) => entry.taskId === input.taskId);
		if (!row) {
			throw new TaskIntentError(
				"task_not_found",
				`Task ${input.taskId} not found in ${input.session}.`,
			);
		}
		if (TASK_INTENT_TERMINAL_STATES.has(row.state) || !isTaskState(row.state)) {
			throw new TaskIntentError(
				"task_not_open",
				`Task ${input.taskId} is ${row.state}; intent registration never reopens or edits a finished task.`,
			);
		}
		const lines = content.split(/\r?\n/);
		const block = readTaskIntentBlock(lines, input.taskId);
		const previous: TaskIntentState = block ?? {
			file_intent: null,
			write: [],
			read: [],
		};
		const next: TaskIntentState = {
			file_intent: previous.file_intent,
			write: write ?? (input.clearWrite ? [] : previous.write),
			read: read ?? (input.clearRead ? [] : previous.read),
		};
		assertDisjointIntentPaths(root, next.write, next.read);
		if (input.readOnly) {
			if (next.write.length > 0) {
				throw new TaskIntentError(
					"conflict",
					`Task ${input.taskId} has registered write paths; add --clear-write to declare it read-only.`,
				);
			}
			const outside = parseTaskFileClaims(
				replaceTaskIntentBlock(lines, input.taskId, block, {
					file_intent: null,
					write: [],
					read: [],
				}).join("\n"),
				rows.map((entry) => entry.taskId),
			).get(input.taskId);
			const outsideWrites =
				(outside?.planned_files.length ?? 0) +
				(outside?.touched_files.length ?? 0);
			if (outsideWrites > 0) {
				throw new TaskIntentError(
					"conflict",
					`Task ${input.taskId} has ${outsideWrites} Files planned or Files touched claims outside the managed block; read-only would contradict them.`,
				);
			}
			next.file_intent = "read_only";
		} else if (write !== undefined) {
			next.file_intent = "write";
		} else if (input.clearWrite && previous.file_intent === "write") {
			next.file_intent = null;
		}
		const nextLines = replaceTaskIntentBlock(lines, input.taskId, block, next);
		if (owner !== undefined && owner !== row.owner) {
			nextLines[row.lineNumber - 1] = renderTaskRow({ ...row, owner }, row);
		}
		assertTaskIntentReadable(nextLines, input.taskId, next);
		const nextContent = `${nextLines.join("\n").replace(/\n*$/g, "")}\n`;
		const indexedRow = parseCanonicalStateBoardTasks(
			input.session,
			paths.taskPath,
			nextContent,
		).tasks.find((task) => task.task_id === input.taskId);
		if (
			!indexedRow ||
			indexedRow.owner !== (owner ?? row.owner) ||
			indexedRow.state !== row.state
		) {
			throw new TaskIntentError(
				"malformed_block",
				"Rendered task metadata is not readable by the index; no changes written.",
			);
		}
		const changed = nextContent !== content;
		const warnings: string[] = [];
		if (changed) {
			runtime.fencingCheck?.();
			atomicWriteText(paths.taskPath, nextContent);
			countHotPathOperation("workbench.canonical_write");
		}
		auxiliaryWarning(
			warnings,
			"local-state refresh",
			() => {
				// An unchanged retry must repair or disclose a previously failed
				// refresh. A fresh index needs no write, preserving byte idempotence.
				if (changed || !validateWorkBenchIndex(root).ok) {
					refreshWorkbenchLocalState(root, input.session);
					if (!changed) {
						const refreshed = validateWorkBenchIndex(root);
						if (!refreshed.ok) throw new Error(refreshed.message);
					}
				}
			},
			runtime,
		);
		return {
			session: input.session,
			task_id: input.taskId,
			state: row.state,
			changed,
			owner: owner ?? row.owner,
			previous_owner: row.owner,
			file_intent: next.file_intent,
			previous_file_intent: previous.file_intent,
			write_paths: next.write,
			read_paths: next.read,
			warnings,
		};
	});
}

export function advanceTaskAfterObservedTest(
	root: string,
	input: WorkbenchTaskRef,
	runtime: InternalLifecycleAuxiliaryRuntime = {},
): string[] {
	const paths = sessionPaths(root, input.session);
	ensureSessionOpenForMutation(root, input.session);
	const state = ensureTaskExists(
		paths.taskPath,
		input.session,
		input.taskId,
	).state;
	if (state === "in_progress") {
		return [
			...transitionTask(
				root,
				{ ...input, state: "implemented_untested" },
				runtime,
			),
			...transitionTask(
				root,
				{ ...input, state: "tested_needs_spec_validation" },
				runtime,
			),
		];
	}
	if (state === "implemented_untested") {
		return transitionTask(
			root,
			{ ...input, state: "tested_needs_spec_validation" },
			runtime,
		);
	}
	if (state === "tested_needs_spec_validation" || state === "done") return [];
	throw new Error(
		`Observed test cannot advance ${input.taskId} from ${state}; start or recover the task first.`,
	);
}

function observedCompletionTransitionChain(
	state: string,
	taskId: string,
): TaskState[] {
	if (state === "in_progress") {
		return ["implemented_untested", "tested_needs_spec_validation", "done"];
	}
	if (state === "implemented_untested") {
		return ["tested_needs_spec_validation", "done"];
	}
	if (state === "tested_needs_spec_validation") return ["done"];
	if (state === "done") return [];
	throw new Error(
		`Observed test cannot advance ${taskId} from ${state}; start or recover the task first.`,
	);
}

export function recordEvidence(
	root: string,
	input: RecordEvidenceInput,
	runtime: InternalLifecycleAuxiliaryRuntime = {},
): EvidenceEntry {
	const entry = withSessionLock(root, input.session, () => {
		const paths = sessionPaths(root, input.session);
		if (!runtime.sessionMutationValidated) {
			ensureSessionOpenForMutation(root, input.session);
		}
		if (!existsSync(paths.sessionDir)) {
			throw sessionNotFoundError(root, input.session, paths.sessionDir);
		}
		const now = new Date();
		const sanitizedCommand = sanitizeEvidenceText(input.command);
		const sanitizedResult = sanitizeEvidenceText(input.result);
		const sanitizedNote = input.note
			? sanitizeEvidenceText(input.note)
			: undefined;
		const provenance: EvidenceProvenance = input.provenance ?? "declared";
		const taskRow = ensureTaskExists(
			paths.taskPath,
			input.session,
			input.taskId,
		);
		const taskState = taskRow.state;
		const completionPolicy = completionPolicyFromNotes(taskRow.notes);
		const inputWarnings = [
			...new Set(
				(input.warnings ?? [])
					.map((warning) =>
						sanitizeEvidenceText(warning).replace(/\s+/g, " ").trim(),
					)
					.filter((warning) => warning.length > 0),
			),
		];
		const evidence: EvidenceEntry = {
			id: evidenceId(now),
			task_id: input.taskId,
			created_at: now.toISOString(),
			command: sanitizedCommand,
			result: sanitizedResult,
			provenance,
			...(isTaskState(taskState ?? "")
				? { task_state: taskState as TaskState }
				: {}),
			purpose: "completion",
			authorization_type: completionPolicy,
			attempt: taskRow.attempt,
			...(inputWarnings.length > 0 ? { warnings: inputWarnings } : {}),
			...(input.verification
				? {
						verification_run_id: input.verification.runId,
						task_attempt: input.verification.taskAttempt,
						verification_attempt: input.verification.verificationAttempt,
						step_index: input.verification.stepIndex,
						step_count: input.verification.stepCount,
						verification_status: input.verification.status,
						duration_ms: input.verification.durationMs,
						command_digest: verificationCommandDigest(sanitizedCommand),
					}
				: {}),
			...(input.failureClass ? { failure_class: input.failureClass } : {}),
			...(input.checkChangedInTask && input.checkChangedInTask.length > 0
				? {
						check_changed_in_task: input.checkChangedInTask.map((entry) => ({
							path: entry.path,
							kind: entry.kind,
						})),
					}
				: {}),
		};
		if (provenance === "observed" && input.exitCode === 0) {
			const worktree = captureEvidenceWorktree(root);
			if (worktree) evidence.worktree = worktree;
		}
		if (provenance === "observed") {
			const evolution = resolveEvolutionConfig(readProjectConfig(root));
			if (evolution.configured) {
				if (!evolution.projectId)
					throw new Error(
						"configured evolution project is missing a stable project UUID",
					);
				evidence.project_id = evolution.projectId;
				evidence.session_id = input.session;
			}
		}
		if (input.exitCode !== undefined) {
			evidence.exit_code = input.exitCode;
		}
		if (input.signal) {
			evidence.signal = input.signal;
		}
		if (
			typeof input.durationMs === "number" &&
			evidence.duration_ms === undefined
		) {
			evidence.duration_ms = input.durationMs;
		}
		if (completionPolicy === "artifact") {
			if (!input.artifact?.trim())
				throw new Error("Artifact completion policy requires --artifact.");
			const resolved = resolveProjectPath(root, input.artifact);
			if (!resolved.ok || !existsSync(resolved.value.path)) {
				throw new Error(
					`Artifact must be an existing repo-safe file: ${input.artifact}`,
				);
			}
			const artifact = relative(root, resolved.value.path).replaceAll(
				"\\",
				"/",
			);
			const sanitizedArtifact = sanitizeEvidenceText(artifact);
			if (sanitizedArtifact !== artifact) {
				throw new Error("Artifact path contains redacted sensitive material.");
			}
			evidence.artifact = sanitizedArtifact;
			evidence.artifact_sha256 = createHash("sha256")
				.update(readFileSync(resolved.value.path))
				.digest("hex");
		} else if (input.artifact) {
			evidence.artifact = sanitizeEvidenceText(input.artifact);
		}
		if (sanitizedNote) {
			evidence.note = sanitizedNote;
		}
		if (completionPolicy === "waiver") {
			const approval = input.approvalContext;
			if (
				approval?.callerType !== "local" ||
				!approval.interactive ||
				approval.trustLevel !== "trusted"
			)
				throw new Error(
					"Waiver completion policy requires a trusted local context.",
				);
			if (!sanitizedNote?.trim())
				throw new Error(
					"Waiver completion policy requires a nonempty reason in --note.",
				);
			evidence.waiver_reason = sanitizedNote.trim();
			evidence.approved_by = "local:interactive";
		}
		runtime.fencingCheck?.();
		if (provenance === "declared") {
			const existing = loadEvidenceEntries(paths.evidencePath).find((entry) =>
				isDuplicateDeclaredEvidence(entry, evidence),
			);
			if (existing) return existing;
		}
		const evidenceFd = openSync(paths.evidencePath, "a");
		let primaryError: unknown;
		let closeError: unknown;
		try {
			writeFileSync(evidenceFd, `${JSON.stringify(evidence)}\n`, "utf8");
			fsyncSync(evidenceFd);
		} catch (error) {
			primaryError = error;
		}
		try {
			closeSync(evidenceFd);
		} catch (error) {
			closeError = error;
		}
		if (primaryError !== undefined) throw primaryError;
		if (closeError !== undefined) throw closeError;
		countHotPathOperation("workbench.canonical_write");
		const warnings: string[] = [...inputWarnings];
		auxiliaryWarning(
			warnings,
			"workbench evidence event",
			() =>
				appendWorkbenchEvent(
					root,
					{
						type: "workbench.record_evidence",
						session: input.session,
						taskId: input.taskId,
						command: sanitizedCommand,
						result: sanitizedResult,
						detail: {
							provenance,
							evidence_id: evidence.id,
						},
					},
					runtime.deferredEventRecords,
				),
			runtime,
		);
		if (provenance === "observed" && !runtime.skipDefaultTelemetry) {
			auxiliaryWarning(
				warnings,
				"tool-exec telemetry",
				() =>
					(() => {
						countHotPathOperation("workbench.telemetry");
						return appendTelemetryEvent(
							root,
							{
								event_type: "tool_exec",
								session_id: input.session,
								task_id: input.taskId,
								cmd_type: firstToken(sanitizedCommand),
								provenance,
								outcome:
									evidenceCompletionStatus([evidence]) === "passed"
										? "success"
										: "failure",
							},
							runtime.deferredEventRecords,
						);
					})(),
				runtime,
			);
		}
		if (!runtime.deferLocalStateRefresh) {
			auxiliaryWarning(
				warnings,
				"local-state refresh",
				() => refreshWorkbenchLocalState(root, input.session),
				runtime,
			);
		}
		evidence.warnings = warnings;
		return evidence;
	});
	return entry;
}

/**
 * Append observed evidence for a terminal task without reopening or otherwise
 * mutating its lifecycle. This deliberately remains append-only: it repairs
 * the evidence ledger, never the State Board or closed-session status.
 */
export function assertClosedTaskReverificationEligible(
	root: string,
	input: Pick<RecordEvidenceInput, "session" | "taskId" | "command">,
): void {
	if (isNoopExecutionCommand(input.command)) {
		throw new Error(
			"Reverification command is a shell no-op and cannot authorize evidence.",
		);
	}
	if (!isSessionClosed(root, input.session)) {
		throw new Error(
			`Session ${input.session} is not closed; reverify is only for closed tasks.`,
		);
	}
	if (readArchivedSessionState(root, input.session).archived) {
		throw new Error(
			`Session ${input.session} is archived; restore it before reverify.`,
		);
	}
	const paths = sessionPaths(root, input.session);
	const task = ensureTaskExists(paths.taskPath, input.session, input.taskId);
	if (task.state !== "done") {
		throw new Error(
			`Task ${input.taskId} is ${task.state}; reverify only accepts closed done tasks.`,
		);
	}
}

export function recordClosedTaskReverification(
	root: string,
	input: RecordEvidenceInput,
): EvidenceEntry {
	return withSessionLock(root, input.session, () => {
		assertClosedTaskReverificationEligible(root, input);
		return recordEvidence(
			root,
			{ ...input, provenance: "observed" },
			{
				sessionMutationValidated: true,
			},
		);
	});
}

export function appendTimelineEntry(
	root: string,
	session: string,
	message: string,
): TimelineEntryResult {
	return withSessionLock(root, session, () => {
		const paths = sessionPaths(root, session);
		ensureSessionOpenForMutation(root, session);
		if (!existsSync(paths.sessionDir)) {
			throw sessionNotFoundError(root, session, paths.sessionDir);
		}
		if (!existsSync(paths.logPath)) {
			throw new Error(`Log file not found: ${paths.logPath}`);
		}
		const trimmed = message.trim();
		if (!trimmed) {
			throw new Error("Timeline message cannot be empty.");
		}
		const current = readFileSync(paths.logPath, "utf8");
		atomicWriteText(paths.logPath, insertTimelineEntry(current, trimmed));
		appendWorkbenchEvent(root, {
			type: "workbench.append_log",
			session,
			command: trimmed,
		});
		refreshWorkbenchLocalState(root, session);
		return { logPath: paths.logPath, message: trimmed };
	});
}

export type VerificationRunRuntime = InternalLifecycleAuxiliaryRuntime & {
	fencingCheck: () => void;
};

export class VerificationRunConflictError extends Error {
	readonly code = "stale_conflict";

	constructor(message: string) {
		super(message);
		this.name = "VerificationRunConflictError";
	}
}

export type PreparedVerificationRun =
	| { kind: "new"; run: VerificationRunStartRecord }
	| { kind: "recovered"; completion: VerificationRunCompletion };

export type VerificationRunCompletion = {
	runId: string;
	evidenceIds: string[];
	done: DoneTaskResult;
	warnings: string[];
};

export function taskAttemptSnapshot(
	root: string,
	input: WorkbenchTaskRef,
): number {
	return withSessionLock(root, input.session, () => {
		const paths = sessionPaths(root, input.session);
		ensureSessionOpenForMutation(root, input.session);
		return ensureTaskExists(paths.taskPath, input.session, input.taskId)
			.attempt;
	});
}

function finalizeRecoveredRun(
	root: string,
	input: WorkbenchTaskRef,
	run: VerificationRunStartRecord,
	runtime: VerificationRunRuntime,
): VerificationRunCompletion {
	const records = readVerificationRunLedger(root, input.session);
	const paths = sessionPaths(root, input.session);
	const task = ensureTaskExists(paths.taskPath, input.session, input.taskId);
	const existingTerminal = terminalForRun(records, run.verification_run_id);
	if (task.attempt !== run.task_attempt) {
		throw new VerificationRunConflictError(
			`Task ${input.taskId} attempt changed before verification finalization.`,
		);
	}
	if (
		task.state !== "in_progress" &&
		task.state !== "implemented_untested" &&
		task.state !== "tested_needs_spec_validation" &&
		!(task.state === "done" && existingTerminal?.status === "passed")
	) {
		throw new VerificationRunConflictError(
			`Task ${input.taskId} became ineligible before verification finalization: ${task.state}.`,
		);
	}
	if (!runHasCompletePassedSteps(records, run)) {
		throw new Error(
			`Verification run is incomplete: ${run.verification_run_id}`,
		);
	}
	const steps = stepsForRun(records, run.verification_run_id);
	const evidenceIds = steps.map((step) => step.evidence_id);
	const authorizingEvidenceId = evidenceIds.at(-1);
	if (!authorizingEvidenceId) {
		throw new Error(
			`Verification run has no evidence: ${run.verification_run_id}`,
		);
	}
	appendVerificationRunTerminal(
		root,
		input.session,
		{
			record_type: "terminal",
			verification_run_id: run.verification_run_id,
			task_id: input.taskId,
			task_attempt: run.task_attempt,
			verification_attempt: run.verification_attempt,
			status: "passed",
			evidence_ids: evidenceIds,
			evidence_count: evidenceIds.length,
			authorizing_evidence_id: authorizingEvidenceId,
			created_at: new Date().toISOString(),
		},
		runtime.fencingCheck,
	);
	const deferredEventRecords: Record<string, unknown>[] = [];
	const done = doneTask(
		root,
		{ ...input, verificationRunId: run.verification_run_id },
		{
			...runtime,
			deferLocalStateRefresh: true,
			deferredEventRecords,
			completeObservedTransitionChain: true,
		},
	);
	const warnings = [...(done.warnings ?? [])];
	auxiliaryWarning(
		warnings,
		"local-state refresh",
		() => refreshWorkbenchLocalState(root, input.session, deferredEventRecords),
		runtime,
	);
	return { runId: run.verification_run_id, evidenceIds, done, warnings };
}

export function prepareVerificationRun(
	root: string,
	input: WorkbenchTaskRef & {
		taskAttemptSnapshot: number;
		commands: string[];
	},
	runtime: VerificationRunRuntime,
): PreparedVerificationRun {
	return withSessionLock(root, input.session, () => {
		runtime.fencingCheck();
		const paths = sessionPaths(root, input.session);
		ensureSessionOpenForMutation(root, input.session);
		const task = ensureTaskExists(paths.taskPath, input.session, input.taskId);
		if (task.attempt !== input.taskAttemptSnapshot) {
			throw new VerificationRunConflictError(
				`Task ${input.taskId} attempt changed before verification started.`,
			);
		}
		if (
			task.state !== "in_progress" &&
			task.state !== "implemented_untested" &&
			task.state !== "tested_needs_spec_validation" &&
			task.state !== "done"
		) {
			throw new VerificationRunConflictError(
				`Task ${input.taskId} is not eligible for verification from ${task.state}.`,
			);
		}

		let records = readVerificationRunLedger(root, input.session);
		const latest = latestRunForTask(records, input.taskId);
		if (latest && latest.task_attempt !== task.attempt) {
			reconcileVerificationEvidenceOrphans(
				root,
				input.session,
				latest,
				runtime.fencingCheck,
			);
			records = readVerificationRunLedger(root, input.session);
			if (!terminalForRun(records, latest.verification_run_id)) {
				const steps = stepsForRun(records, latest.verification_run_id);
				appendVerificationRunTerminal(
					root,
					input.session,
					{
						record_type: "terminal",
						verification_run_id: latest.verification_run_id,
						task_id: input.taskId,
						task_attempt: latest.task_attempt,
						verification_attempt: latest.verification_attempt,
						status: "superseded",
						evidence_ids: steps.map((step) => step.evidence_id),
						evidence_count: steps.length,
						created_at: new Date().toISOString(),
					},
					runtime.fencingCheck,
				);
			}
		} else if (latest) {
			reconcileVerificationEvidenceOrphans(
				root,
				input.session,
				latest,
				runtime.fencingCheck,
			);
			records = readVerificationRunLedger(root, input.session);
			const terminal = terminalForRun(records, latest.verification_run_id);
			if (
				terminal?.status === "passed" &&
				runHasCompletePassedSteps(records, latest)
			) {
				return {
					kind: "recovered",
					completion: finalizeRecoveredRun(root, input, latest, runtime),
				};
			}
			if (!terminal) {
				if (runHasCompletePassedSteps(records, latest)) {
					return {
						kind: "recovered",
						completion: finalizeRecoveredRun(root, input, latest, runtime),
					};
				}
				const steps = stepsForRun(records, latest.verification_run_id);
				appendVerificationRunTerminal(
					root,
					input.session,
					{
						record_type: "terminal",
						verification_run_id: latest.verification_run_id,
						task_id: input.taskId,
						task_attempt: latest.task_attempt,
						verification_attempt: latest.verification_attempt,
						status: "superseded",
						evidence_ids: steps.map((step) => step.evidence_id),
						evidence_count: steps.length,
						created_at: new Date().toISOString(),
					},
					runtime.fencingCheck,
				);
			}
		}
		if (task.state === "done") {
			throw new VerificationRunConflictError(
				`Task ${input.taskId} is already done and has no recoverable verification run.`,
			);
		}

		records = readVerificationRunLedger(root, input.session);
		const run: VerificationRunStartRecord = {
			record_type: "start",
			verification_run_id: `VR-${randomUUID()}`,
			task_id: input.taskId,
			task_attempt: task.attempt,
			verification_attempt: nextVerificationAttempt(records, input.taskId),
			step_count: input.commands.length,
			commands: input.commands.map((command, index) => ({
				step_index: index + 1,
				command_digest: verificationCommandDigest(
					sanitizeEvidenceCommand(command),
				),
			})),
			created_at: new Date().toISOString(),
		};
		appendVerificationRunStart(root, input.session, run, runtime.fencingCheck);
		return { kind: "new", run };
	});
}

export function recordVerificationRunStep(
	root: string,
	input: WorkbenchTaskRef & {
		run: VerificationRunStartRecord;
		stepIndex: number;
		command: string;
		status: VerificationRunStatus;
		exitCode: number;
		durationMs: number;
		signal?: string;
		artifact?: string;
		note?: string;
		warnings?: string[];
	},
	runtime: VerificationRunRuntime,
): EvidenceEntry {
	return withSessionLock(root, input.session, () => {
		runtime.fencingCheck();
		const paths = sessionPaths(root, input.session);
		ensureSessionOpenForMutation(root, input.session);
		const task = ensureTaskExists(paths.taskPath, input.session, input.taskId);
		if (task.attempt !== input.run.task_attempt) {
			throw new VerificationRunConflictError(
				`Task ${input.taskId} attempt changed during verification.`,
			);
		}
		if (
			task.state !== "in_progress" &&
			task.state !== "implemented_untested" &&
			task.state !== "tested_needs_spec_validation"
		) {
			throw new VerificationRunConflictError(
				`Task ${input.taskId} became ineligible during verification: ${task.state}.`,
			);
		}
		const records = readVerificationRunLedger(root, input.session);
		const latest = latestRunForTask(records, input.taskId);
		if (
			latest?.verification_run_id !== input.run.verification_run_id ||
			latest.task_attempt !== input.run.task_attempt ||
			latest.verification_attempt !== input.run.verification_attempt
		) {
			throw new VerificationRunConflictError(
				`Verification run is no longer current for ${input.taskId}.`,
			);
		}
		if (terminalForRun(records, input.run.verification_run_id)) {
			throw new VerificationRunConflictError(
				`Verification run is already terminal: ${input.run.verification_run_id}`,
			);
		}
		const sanitizedCommand = sanitizeEvidenceCommand(input.command);
		const commandDigest = verificationCommandDigest(sanitizedCommand);
		if (
			input.run.commands[input.stepIndex - 1]?.command_digest !== commandDigest
		) {
			throw new Error(
				`Verification command changed for step ${input.stepIndex}/${input.run.step_count}.`,
			);
		}
		const deferredEventRecords: Record<string, unknown>[] = [];
		const evidence = recordEvidence(
			root,
			{
				session: input.session,
				taskId: input.taskId,
				command: sanitizedCommand,
				result: input.status === "passed" ? "passed" : "failed",
				exitCode: input.exitCode,
				...(input.signal ? { signal: input.signal } : {}),
				provenance: "observed",
				verification: {
					runId: input.run.verification_run_id,
					taskAttempt: input.run.task_attempt,
					verificationAttempt: input.run.verification_attempt,
					stepIndex: input.stepIndex,
					stepCount: input.run.step_count,
					status: input.status,
					durationMs: input.durationMs,
				},
				...(input.artifact ? { artifact: input.artifact } : {}),
				...(input.note ? { note: input.note } : {}),
				...(input.warnings ? { warnings: input.warnings } : {}),
			},
			{
				...runtime,
				deferLocalStateRefresh: true,
				deferredEventRecords,
				sessionMutationValidated: true,
			},
		);
		appendVerificationRunStep(
			root,
			input.session,
			{
				record_type: "step",
				verification_run_id: input.run.verification_run_id,
				task_id: input.taskId,
				task_attempt: input.run.task_attempt,
				verification_attempt: input.run.verification_attempt,
				step_index: input.stepIndex,
				step_count: input.run.step_count,
				command_digest: commandDigest,
				evidence_id: evidence.id,
				status: input.status,
				exit_code: input.exitCode,
				...(input.signal ? { signal: input.signal } : {}),
				duration_ms: input.durationMs,
				created_at: new Date().toISOString(),
			},
			runtime.fencingCheck,
		);
		const warnings = evidence.warnings ?? [];
		if (deferredEventRecords.length > 0) {
			auxiliaryWarning(
				warnings,
				"event ledger batch",
				() => appendEventLedgerRecords(root, deferredEventRecords),
				runtime,
			);
		}
		evidence.warnings = warnings;
		return evidence;
	});
}

export function failVerificationRun(
	root: string,
	input: WorkbenchTaskRef & {
		run: VerificationRunStartRecord;
		terminalStatus?: "failed" | "interrupted";
	},
	runtime: VerificationRunRuntime,
): { evidenceIds: string[]; warnings: string[] } {
	return withSessionLock(root, input.session, () => {
		runtime.fencingCheck();
		reconcileVerificationEvidenceOrphans(
			root,
			input.session,
			input.run,
			runtime.fencingCheck,
		);
		const records = readVerificationRunLedger(root, input.session);
		const steps = stepsForRun(records, input.run.verification_run_id);
		const failed = steps.find((step) => step.status !== "passed");
		appendVerificationRunTerminal(
			root,
			input.session,
			{
				record_type: "terminal",
				verification_run_id: input.run.verification_run_id,
				task_id: input.taskId,
				task_attempt: input.run.task_attempt,
				verification_attempt: input.run.verification_attempt,
				status: input.terminalStatus ?? "failed",
				evidence_ids: steps.map((step) => step.evidence_id),
				evidence_count: steps.length,
				...(failed ? { failed_step: failed.step_index } : {}),
				created_at: new Date().toISOString(),
			},
			runtime.fencingCheck,
		);
		const warnings: string[] = [];
		auxiliaryWarning(
			warnings,
			"local-state refresh",
			() => refreshWorkbenchLocalState(root, input.session),
			runtime,
		);
		return {
			evidenceIds: steps.map((step) => step.evidence_id),
			warnings,
		};
	});
}

export function completeVerificationRun(
	root: string,
	input: WorkbenchTaskRef & { run: VerificationRunStartRecord },
	runtime: VerificationRunRuntime,
): VerificationRunCompletion {
	return withSessionLock(root, input.session, () => {
		runtime.fencingCheck();
		return finalizeRecoveredRun(root, input, input.run, runtime);
	});
}

export type DoneTaskResult = {
	authorizingEvidenceId: string;
	warnings?: string[];
};

export function doneTask(
	root: string,
	input: WorkbenchTaskRef & { verificationRunId?: string },
	runtime: InternalLifecycleAuxiliaryRuntime = {},
): DoneTaskResult {
	return withSessionLock(root, input.session, () => {
		const paths = sessionPaths(root, input.session);
		if (!runtime.sessionMutationValidated) {
			ensureSessionOpenForMutation(root, input.session);
		}
		const allEntries = (
			runtime.authorizingEvidence
				? [runtime.authorizingEvidence]
				: loadEvidenceEntries(paths.evidencePath)
		).filter((entry) => entry.task_id === input.taskId);
		const evidenceSnapshot = runtime.authorizingEvidence;
		const canReuseEvidenceSnapshot =
			evidenceSnapshot?.task_id === input.taskId &&
			isTaskState(evidenceSnapshot.task_state ?? "") &&
			typeof evidenceSnapshot.attempt === "number" &&
			evidenceSnapshot.authorization_type !== undefined;
		const taskRow = canReuseEvidenceSnapshot
			? null
			: ensureTaskExists(paths.taskPath, input.session, input.taskId);
		const taskState = canReuseEvidenceSnapshot
			? (evidenceSnapshot.task_state as TaskState)
			: (taskRow?.state ?? "unknown");
		const taskAttempt = canReuseEvidenceSnapshot
			? (evidenceSnapshot.attempt as number)
			: (taskRow?.attempt ?? 0);
		const completionPolicy = canReuseEvidenceSnapshot
			? (evidenceSnapshot.authorization_type as CompletionPolicy)
			: completionPolicyFromNotes(taskRow?.notes ?? "");
		const entries = allEntries.filter(
			(entry) => (entry.attempt ?? 0) === taskAttempt,
		);
		const authorization = evidenceCompletionAuthorization(
			entries,
			completionPolicy,
		);
		if (authorization.status !== "passed" || !authorization.evidenceId) {
			if (allEntries.length > entries.length) {
				throw new Error(
					`Task ${input.taskId} requires evidence recorded after the latest problem/restart transition.`,
				);
			}
			const latest = entries.at(-1);
			const evidenceId = typeof latest?.id === "string" ? latest.id : undefined;
			const evidenceProvenance =
				typeof latest?.provenance === "string" ? latest.provenance : undefined;
			const evidenceExitCode =
				typeof latest?.exit_code === "number" ? latest.exit_code : undefined;
			let evidenceRejection = "missing_evidence";
			let evidenceReason = "no evidence found";
			if (latest) {
				const label = evidenceId ?? "latest evidence";
				if (evidenceProvenance === "declared") {
					evidenceRejection = "declared_not_observed";
					const declaredCount = entries.filter(
						(entry) => entry.provenance === "declared",
					).length;
					evidenceReason = `${label} is declared, not observed: ${declaredCount} declared note${declaredCount === 1 ? "" : "s"} found; AFOL has to run the check itself`;
				} else if (evidenceProvenance !== "observed") {
					evidenceRejection = "provenance_not_observed";
					evidenceReason = `${label} has no observed provenance`;
				} else if (evidenceExitCode !== 0) {
					evidenceRejection = "observed_exit_nonzero";
					evidenceReason = `${label} is observed with exit_code ${evidenceExitCode ?? "n/a"}, not 0`;
				} else {
					evidenceRejection = "not_authorizing";
					evidenceReason = `${label} does not authorize completion`;
				}
			}
			throw new DoneEvidenceAuthorizationError({
				taskId: input.taskId,
				session: input.session,
				...(evidenceId ? { evidenceId } : {}),
				...(evidenceProvenance ? { evidenceProvenance } : {}),
				...(evidenceExitCode !== undefined ? { evidenceExitCode } : {}),
				evidenceRejection,
				evidenceReason,
			});
		}
		const authorizingEntry = entries.find(
			(entry) => entry.id === authorization.evidenceId,
		);
		if (authorizingEntry?.verification_run_id) {
			if (
				input.verificationRunId &&
				input.verificationRunId !== authorizingEntry.verification_run_id
			) {
				throw new Error(
					`Authorizing evidence belongs to a different verification run: ${authorizingEntry.verification_run_id}`,
				);
			}
			if (
				!verificationRunAuthorizes(
					root,
					input.session,
					input.taskId,
					taskAttempt,
					authorization.evidenceId,
					authorizingEntry.verification_run_id,
				)
			) {
				throw new Error(
					`Task ${input.taskId} requires a complete matching verification run.`,
				);
			}
		}
		if (
			completionPolicy === "artifact" &&
			authorizingEntry?.artifact &&
			authorizingEntry.artifact_sha256
		) {
			assertArtifactCurrent(
				root,
				authorizingEntry.artifact,
				authorizingEntry.artifact_sha256,
			);
		}
		if (taskState === "done") {
			return { authorizingEvidenceId: authorization.evidenceId };
		}
		const completionTransitions = runtime.completeObservedTransitionChain
			? observedCompletionTransitionChain(taskState, input.taskId)
			: (["done"] as const);
		runtime.fencingCheck?.();
		transitionTaskStateChain(
			paths.taskPath,
			input.taskId,
			completionTransitions,
		);
		const warnings: string[] = [];
		if (runtime.completeObservedTransitionChain) {
			let from = taskState;
			for (const to of completionTransitions.slice(0, -1)) {
				auxiliaryWarning(
					warnings,
					"workbench transition event",
					() =>
						appendWorkbenchEvent(
							root,
							{
								type: "workbench.transition_task",
								session: input.session,
								taskId: input.taskId,
								detail: { from, to },
							},
							runtime.deferredEventRecords,
						),
					runtime,
				);
				from = to;
			}
		}
		auxiliaryWarning(
			warnings,
			"workbench done event",
			() =>
				appendWorkbenchEvent(
					root,
					{
						type: "workbench.mark_done",
						session: input.session,
						taskId: input.taskId,
					},
					runtime.deferredEventRecords,
				),
			runtime,
		);
		return {
			authorizingEvidenceId: authorization.evidenceId,
			...(warnings.length > 0 ? { warnings } : {}),
		};
	});
}

export type CompleteObservedTaskInput = Omit<
	RecordEvidenceInput,
	"result" | "provenance" | "exitCode"
> & { exitCode: number; taskAttemptSnapshot?: number };

export type CompleteObservedTaskResult = {
	evidence: EvidenceEntry;
	done?: DoneTaskResult;
	warnings: string[];
};

export type CompleteObservedTasksInput = Omit<
	CompleteObservedTaskInput,
	"taskId"
> & {
	taskIds: readonly string[];
	taskAttemptSnapshots?: Readonly<Record<string, number>>;
};

export type CompleteObservedTasksResult = {
	evidence: EvidenceEntry[];
	done: DoneTaskResult[];
	warnings: string[];
};

function assertObservedBatchTaskRows(
	root: string,
	session: string,
	taskIds: readonly string[],
	expectedAttempts?: Readonly<Record<string, number>>,
): Record<string, number> {
	ensureSessionOpenForMutation(root, session);
	const paths = sessionPaths(root, session);
	const rows = readTaskRows(paths.taskPath);
	const attempts: Record<string, number> = {};
	for (const taskId of taskIds) {
		const row = rows.find((entry) => entry.taskId === taskId);
		if (!row) {
			throw new Error(`Task ${taskId} not found in ${session}.`);
		}
		observedCompletionTransitionChain(row.state, taskId);
		if (completionPolicyFromNotes(row.notes) !== "execution") {
			throw new Error(
				`Batch done supports execution-policy tasks only: ${taskId}.`,
			);
		}
		if (expectedAttempts && row.attempt !== expectedAttempts[taskId]) {
			throw new Error(
				`Task ${taskId} attempt changed during shared verification.`,
			);
		}
		attempts[taskId] = row.attempt;
	}
	return attempts;
}

function assertObservedBatchTaskAttempts(
	root: string,
	session: string,
	taskIds: readonly string[],
	expectedAttempts: Readonly<Record<string, number>>,
): void {
	const rows = readTaskRows(sessionPaths(root, session).taskPath);
	for (const taskId of taskIds) {
		const row = rows.find((entry) => entry.taskId === taskId);
		if (!row) {
			throw new Error(`Task ${taskId} not found in ${session}.`);
		}
		if (row.attempt !== expectedAttempts[taskId]) {
			throw new Error(
				`Task ${taskId} attempt changed during shared verification.`,
			);
		}
	}
}

export function assertObservedBatchTasksReady(
	root: string,
	input: { session: string; taskIds: readonly string[] },
): Record<string, number> {
	return withSessionLock(root, input.session, () => {
		return assertObservedBatchTaskRows(root, input.session, input.taskIds);
	});
}

/** Complete an observed test and task under one lock without derived refreshes. */
export function completeObservedTask(
	root: string,
	input: CompleteObservedTaskInput,
	runtime: LifecycleAuxiliaryRuntime = {},
): CompleteObservedTaskResult {
	return withSessionLock(root, input.session, () => {
		ensureSessionOpenForMutation(root, input.session);
		if (input.taskAttemptSnapshot !== undefined) {
			const task = ensureTaskExists(
				sessionPaths(root, input.session).taskPath,
				input.session,
				input.taskId,
			);
			if (task.attempt !== input.taskAttemptSnapshot) {
				throw new VerificationRunConflictError(
					`Task ${input.taskId} attempt changed during verification.`,
				);
			}
		}
		const warnings: string[] = [];
		const deferredEventRecords: Record<string, unknown>[] = [];
		const evidence = recordEvidence(
			root,
			{
				...input,
				result: input.exitCode === 0 ? "passed" : "failed",
				provenance: "observed",
			},
			{
				...runtime,
				deferLocalStateRefresh: true,
				skipDefaultTelemetry: true,
				deferredEventRecords,
				sessionMutationValidated: true,
			},
		);
		warnings.push(...(evidence.warnings ?? []));
		if (input.exitCode !== 0) {
			commitDeferredEventRecordsWithWarning(
				warnings,
				root,
				deferredEventRecords,
				runtime,
			);
			return { evidence, warnings };
		}
		const done = doneTask(root, input, {
			...runtime,
			deferLocalStateRefresh: true,
			deferredEventRecords,
			completeObservedTransitionChain: true,
			sessionMutationValidated: true,
			authorizingEvidence: evidence,
		});
		warnings.push(...(done.warnings ?? []));
		commitDeferredEventRecordsWithWarning(
			warnings,
			root,
			deferredEventRecords,
			runtime,
		);
		return { done, evidence, warnings };
	});
}

/** Apply one observed verification result to multiple tasks under one lock. */
export function completeObservedTasks(
	root: string,
	input: CompleteObservedTasksInput,
	runtime: LifecycleAuxiliaryRuntime = {},
): CompleteObservedTasksResult {
	return withSessionLock(root, input.session, () => {
		ensureSessionOpenForMutation(root, input.session);
		const taskIds = [...new Set(input.taskIds)];
		if (taskIds.length < 2) {
			throw new Error("Batch completion requires at least two tasks.");
		}
		runtime.fencingCheck?.();
		if (input.taskAttemptSnapshots) {
			assertObservedBatchTaskAttempts(
				root,
				input.session,
				taskIds,
				input.taskAttemptSnapshots,
			);
		}
		if (input.exitCode === 0) {
			assertObservedBatchTaskRows(
				root,
				input.session,
				taskIds,
				input.taskAttemptSnapshots,
			);
		}

		const evidence: EvidenceEntry[] = [];
		const done: DoneTaskResult[] = [];
		const warnings: string[] = [];
		const deferredEventRecords: Record<string, unknown>[] = [];
		const { fencingCheck: _fencingCheck, ...commitRuntime } = runtime;
		const paths = sessionPaths(root, input.session);
		// A failed batch must be able to restore both files after any append.
		assertReplacementMetadata(paths.taskPath);
		assertReplacementMetadata(paths.evidencePath);
		const originalTask = readFileSync(paths.taskPath, "utf8");
		const hadEvidence = existsSync(paths.evidencePath);
		const originalEvidence = hadEvidence
			? readFileSync(paths.evidencePath, "utf8")
			: "";
		try {
			// Persist every observed result before any State Board transition so a
			// partial batch can never mark a task done without its evidence.
			for (const taskId of taskIds) {
				const entry = recordEvidence(
					root,
					{
						...input,
						taskId,
						result: input.exitCode === 0 ? "passed" : "failed",
						provenance: "observed",
					},
					{
						...commitRuntime,
						deferLocalStateRefresh: true,
						skipDefaultTelemetry: true,
						deferredEventRecords,
						sessionMutationValidated: true,
					},
				);
				evidence.push(entry);
				warnings.push(...(entry.warnings ?? []));
			}
			if (input.exitCode === 0) {
				for (const taskId of taskIds) {
					const entry = evidence.find(
						(candidate) => candidate.task_id === taskId,
					);
					if (!entry) {
						throw new Error(`Observed batch evidence missing for ${taskId}.`);
					}
					const completion = doneTask(
						root,
						{ session: input.session, taskId },
						{
							...commitRuntime,
							deferLocalStateRefresh: true,
							deferredEventRecords,
							completeObservedTransitionChain: true,
							sessionMutationValidated: true,
							authorizingEvidence: entry,
						},
					);
					done.push(completion);
					warnings.push(...(completion.warnings ?? []));
				}
			}
		} catch (error) {
			atomicWriteText(paths.taskPath, originalTask);
			if (hadEvidence) {
				atomicWriteText(paths.evidencePath, originalEvidence);
			} else if (existsSync(paths.evidencePath)) {
				unlinkSync(paths.evidencePath);
			}
			throw error;
		}
		commitDeferredEventRecordsWithWarning(
			warnings,
			root,
			deferredEventRecords,
			runtime,
		);
		return {
			evidence,
			done,
			warnings: [...new Set(warnings)],
		};
	});
}

export function closeSession(
	root: string,
	session: string,
	options: CloseSessionOptions = {},
	runtime: LifecycleAuxiliaryRuntime = {},
): CloseSessionResult {
	const finishMeasurement = beginHotPathMeasurement("close");
	const result = withSessionLock(root, session, () => {
		const paths = sessionPaths(root, session);
		if (!existsSync(paths.sessionDir)) {
			throw new Error(`Session folder not found: ${session}`);
		}
		const state = readTaskLifecycleState(paths.taskPath, session);
		const localStatePresence = captureCloseLocalStateIndexPresence(root);
		let taskRows = readTaskRows(paths.taskPath);
		let closeEventRecorded: boolean;
		if (state.kind === "closed") {
			markPlanMetadataClosed(paths.planPath, session, state.closedAt);
		}
		if (state.kind === "open") {
			assertValidEventLedger(root);
			closeEventRecorded = false;
		} else {
			closeEventRecorded = closeDiagnosticState(root, session);
		}
		const reportPath = join(paths.sessionDir, `${session}_report_01.md`);
		const reportRelativePath = relative(root, reportPath).replaceAll("\\", "/");
		let reportStatus: CloseSessionReport["status"] = existsSync(reportPath)
			? "existing"
			: "missing";
		let summarySource: CloseSessionReport["summary_source"] = "state";
		let summary = options.summary?.trim() ?? "";
		const originalTask = readFileSync(paths.taskPath, "utf8");
		const originalPlan = existsSync(paths.planPath)
			? readFileSync(paths.planPath, "utf8")
			: undefined;
		const hadLog = existsSync(paths.logPath);
		const originalLog = hadLog
			? readFileSync(paths.logPath, "utf8")
			: "# Log\n";
		const logSummary = readLogSummary(originalLog);
		let continuation: NewWorkstreamResult | undefined;
		let recoveredContinuation: string | undefined;
		let continuationTheme = "";
		let continuationCarryRows: TaskRow[] = [];
		let continuationCarryReason = "";
		let continuationMappedSourceTask: string | undefined;
		const preserveContinuation = (): string | undefined => {
			if (!continuation) return undefined;
			const continuationSession = continuation.session;
			let mappingStatus = "";
			try {
				const currentTask = readFileSync(paths.taskPath, "utf8");
				if (currentTask === originalTask && continuationCarryRows.length > 0) {
					transitionTaskStateChains(
						paths.taskPath,
						continuationCarryRows.map((row) => ({
							taskId: row.taskId,
							nextStates: carryOpenTransitionChain(row.state),
							notesSuffix: `destination=${continuationSession} reason=${continuationCarryReason}`,
						})),
					);
					continuationMappedSourceTask = readFileSync(paths.taskPath, "utf8");
				} else if (
					continuationMappedSourceTask === undefined ||
					currentTask !== continuationMappedSourceTask
				) {
					mappingStatus =
						"; source task state changed, so review its continuation mapping manually";
				}
			} catch {
				mappingStatus =
					"; source-to-continuation mapping could not be verified, so review the source task file";
			}
			try {
				refreshWorkbenchLocalState(root);
			} catch {
				// Preserve the close error and linked continuation if index refresh fails.
			}
			return `preserved continuation ${continuationSession} as an open session; resume it and retry close${mappingStatus}`;
		};
		const checklistCloseWarnings: string[] = [];
		let evidenceFreshness: TaskEvidenceFreshness[] = [];
		let freshnessWarnings: string[] = [];
		if (state.kind === "open") {
			// Check the whole close before carrying tasks or publishing a report.
			// A protected file would also reject the compensating write.
			assertReplacementMetadata(paths.taskPath);
			if (originalPlan !== undefined) assertReplacementMetadata(paths.planPath);
			// A canonical summary can be read from a protected log without rewriting it.
			const knownSummary =
				summary ||
				(reportStatus === "missing" && options.allowNoReport
					? `Report waived: ${options.reason?.trim()}`
					: logSummary);
			if (
				!knownSummary ||
				canonicalizeLogSummary(originalLog, closeMarkdownText(knownSummary)) !==
					originalLog
			)
				assertReplacementMetadata(paths.logPath);
			if (reportStatus === "missing" && !options.allowNoReport)
				assertReplacementMetadata(reportPath);
			const blockingRows = options.discard
				? []
				: taskRows.filter((row) => BLOCKING_STATES.has(row.state));
			if (blockingRows.length > 0) {
				if (options.carryOpen) {
					const reason = options.reason?.trim();
					if (!reason)
						throw new Error("Missing --reason for close carry-open.");
					const carryReason = sanitizeCarryOpenReason(reason);
					if (!carryReason)
						throw new Error("Missing --reason for close carry-open.");
					// Detect stale task evidence before creating a continuation. Keep the
					// post-transfer verification for changes during the handoff.
					const invalid = verifyWorkbenchTasks(
						paths.sessionDir,
						true,
						root,
					).issues.find(
						(issue) => issue.type === "invalid_evidence" && issue.taskId,
					);
					if (invalid)
						throw new Error(
							`Session ${session} failed strict verification: ${invalid.message}`,
						);
					continuationCarryRows = blockingRows;
					continuationCarryReason = carryReason;
					const carry = carryOpenMetadata(
						session,
						state.document,
						blockingRows,
						carryReason,
					);
					continuationCarryRows = blockingRows;
					continuationCarryReason = carryReason;
					continuation = newWorkstream(root, carry.theme, carry.metadata, {
						deferNewSessionAuxiliary: true,
					});
					const continuationSession = continuation.session;
					continuationTheme = carry.theme;
					try {
						options.onContinuationCreated?.(continuationSession);
						transitionTaskStateChains(
							paths.taskPath,
							blockingRows.map((row) => ({
								taskId: row.taskId,
								nextStates: carryOpenTransitionChain(row.state),
								notesSuffix: `destination=${continuationSession} reason=${carryReason}`,
							})),
						);
						taskRows = readTaskRows(paths.taskPath);
						continuationMappedSourceTask = readFileSync(paths.taskPath, "utf8");
					} catch (error) {
						const preservation = preserveContinuation();
						throw preservation
							? new Error(`${(error as Error).message}; ${preservation}`)
							: error;
					}
				} else {
					const labels = blockingRows
						.map((row) => `${row.taskId}:${row.state}`)
						.join(", ");
					const first = blockingRows[0];
					const next =
						first?.state === "pending"
							? `afol start -S ${session} -T ${first.taskId}`
							: first
								? `afol done -S ${session} -T ${first.taskId} -x "<put your real verification command here>" --close`
								: "afol s";
					throw new Error(
						`Session ${session} has blocking tasks: ${labels}.\nnext: ${next}`,
					);
				}
			} else if (options.carryOpen) {
				recoveredContinuation =
					carriedContinuationSession(root, state.document, taskRows) ??
					undefined;
				if (!recoveredContinuation) {
					throw new Error(`Session ${session} has no open tasks to carry.`);
				}
			}
			const verification = verifyWorkbenchTasks(paths.sessionDir, true, root);
			if (options.admitLegacyBaseline) {
				const baseline = validLegacyEvidenceBaseline(root);
				verification.issues = verification.issues.filter(
					(issue) =>
						!admitsLegacyEvidenceIssue(
							baseline,
							paths.sessionDir,
							issue,
							false,
						),
				);
				verification.allCompleted =
					verification.openTasks.length === 0 &&
					!verification.issues.some(isBlockingVerifyIssue);
			}
			if (options.admitTransitionAdmission) {
				verification.issues = verification.issues.filter(
					(issue) =>
						!admitsEvidenceTransitionIssue(
							root,
							paths.sessionDir,
							issue,
							verification.openTasks.length > 0,
						),
				);
				verification.allCompleted =
					verification.openTasks.length === 0 &&
					!verification.issues.some(isBlockingVerifyIssue);
			}
			pushChecklistCloseWarnings(checklistCloseWarnings, verification);
			if (!verification.allCompleted && !options.discard) {
				const message =
					verification.issues.map((issue) => issue.message).join("; ") ||
					"strict verification failed";
				const closeError = new Error(
					`Session ${session} failed strict verification: ${message}`,
				);
				const preservation = preserveContinuation();
				throw preservation
					? new Error(`${closeError.message}; ${preservation}`)
					: closeError;
			}
			if (reportStatus === "missing") {
				if (!options.allowNoReport) {
					reportStatus = "created";
				} else {
					reportStatus = "waived";
				}
				if (options.allowNoReport && !options.reason?.trim()) {
					throw new Error(
						"Missing --reason for close allow-no-report override.",
					);
				}
			}
			let reportEvidence: EvidenceEntry[] | undefined;
			const getReportEvidence = () => {
				reportEvidence ??= loadEvidenceEntries(paths.evidencePath);
				return reportEvidence;
			};
			if (summary) {
				summarySource = "flag";
			} else if (reportStatus === "waived") {
				summary = `Report waived: ${options.reason?.trim()}`;
				summarySource = "waiver";
			} else if (logSummary) {
				summary = logSummary;
				summarySource = "log";
			} else {
				summary = factualCloseSummary(taskRows, getReportEvidence());
				summarySource = "state";
			}
			evidenceFreshness = evaluateCloseEvidenceFreshness(
				root,
				session,
				taskRows,
				getReportEvidence(),
			);
			freshnessWarnings = evidenceFreshness.flatMap((entry) =>
				entry.warning ? [entry.warning] : [],
			);
			const summaryText = closeMarkdownText(summary);
			const reportSummary =
				summarySource === "flag" || summarySource === "log"
					? `declared: ${summaryText}`
					: summaryText;
			const nextLog = canonicalizeLogSummary(originalLog, summaryText);
			const reportWasPresent = existsSync(reportPath);
			let reportCreated = false;
			let logWritten = false;
			try {
				if (reportStatus === "created") {
					atomicWriteText(
						reportPath,
						renderCloseReport(
							session,
							taskRows,
							getReportEvidence(),
							reportSummary,
							freshnessWarnings,
						),
						{ syncDirectory: false },
					);
					countHotPathOperation("workbench.canonical_write");
					reportCreated = !reportWasPresent;
				}
				if (nextLog !== originalLog) {
					atomicWriteText(paths.logPath, nextLog, {
						syncDirectory: false,
					});
					countHotPathOperation("workbench.canonical_write");
					logWritten = true;
				}
				const closedAt = new Date().toISOString();
				markTaskMetadataClosed(paths.taskPath, session, closedAt);
				markPlanMetadataClosed(paths.planPath, session, closedAt);
			} catch (error) {
				atomicWriteText(paths.taskPath, originalTask);
				if (originalPlan !== undefined) {
					atomicWriteText(paths.planPath, originalPlan);
				}
				if (reportCreated) {
					unlinkSync(reportPath);
				}
				if (logWritten) {
					if (hadLog) {
						atomicWriteText(paths.logPath, originalLog);
					} else if (existsSync(paths.logPath)) {
						unlinkSync(paths.logPath);
					}
				}
				const preservation = preserveContinuation();
				throw preservation
					? new Error(`${(error as Error).message}; ${preservation}`)
					: error;
			}
		} else {
			// An omitted close event can be recovered after an interrupted auxiliary
			// write, but only if the durable close is strictly terminally coherent.
			if (!closeEventRecorded) {
				const verification = verifyWorkbenchTasks(paths.sessionDir, true, root);
				if (options.admitTransitionAdmission) {
					verification.issues = verification.issues.filter(
						(issue) =>
							!admitsEvidenceTransitionIssue(
								root,
								paths.sessionDir,
								issue,
								verification.openTasks.length > 0,
							),
					);
					verification.allCompleted =
						verification.openTasks.length === 0 &&
						!verification.issues.some(isBlockingVerifyIssue);
				}
				pushChecklistCloseWarnings(checklistCloseWarnings, verification);
				if (!verification.allCompleted) {
					const message =
						verification.issues.map((issue) => issue.message).join("; ") ||
						"strict verification failed";
					throw new Error(
						`Session ${session} has incoherent durable close state: ${message}`,
					);
				}
			}
			if (!summary) {
				if (logSummary?.startsWith("Report waived:")) {
					if (reportStatus === "missing") {
						reportStatus = "waived";
					}
					summarySource = "waiver";
				} else if (logSummary) {
					summarySource = "log";
				} else if (reportStatus === "existing") {
					summarySource = "state";
				}
			}
		}

		const warnings =
			reportStatus === "waived" || reportStatus === "missing"
				? evaluateCloseWarnings(session, paths.sessionDir)
				: [];
		warnings.push(...checklistCloseWarnings);
		warnings.push(...freshnessWarnings);
		if (continuation) {
			const continuationSession = continuation.session;
			auxiliaryWarning(
				warnings,
				"workbench new event",
				() =>
					appendWorkbenchEvent(root, {
						type: "workbench.new",
						session: continuationSession,
						detail: { theme: continuationTheme },
					}),
				runtime,
			);
			auxiliaryWarning(
				warnings,
				"session-start telemetry",
				() =>
					appendTelemetryEvent(root, {
						event_type: "session_start",
						session_id: continuationSession,
						cmd_type: "new",
						outcome: "success",
					}),
				runtime,
			);
		}

		const deferredEventRecords: Record<string, unknown>[] = [];
		for (const [alreadyRecorded, writeDiagnostic] of [
			[
				closeEventRecorded,
				() =>
					appendWorkbenchEvent(
						root,
						{
							type: "workbench.close",
							session,
							...(options.discard
								? {
										detail: {
											discarded: true,
											reason: options.reason ?? "",
										},
									}
								: {}),
						},
						deferredEventRecords,
					),
			],
		] as const) {
			if (alreadyRecorded) {
				continue;
			}
			try {
				writeDiagnostic();
			} catch {
				warnings.push(
					"close diagnostic preparation failed after the durable close commit; the durable task metadata remains authoritative.",
				);
			}
		}
		commitDeferredEventRecordsWithWarning(
			warnings,
			root,
			deferredEventRecords,
			runtime,
		);
		if (existsSync(paths.activeSessionPath)) {
			try {
				const active = readFileSync(paths.activeSessionPath, "utf8").trim();
				if (active === session) {
					unlinkSync(paths.activeSessionPath);
				}
			} catch {
				warnings.push(
					`active session cleanup failed after the durable close commit; rerun close for ${session}.`,
				);
			}
		}

		if (state.kind === "open") {
			warnings.push(...observeCompletedSession(root, session, runtime));
		}
		auxiliaryWarning(
			warnings,
			"local-state refresh",
			() => refreshCloseLocalStateIndexes(root, localStatePresence),
			runtime,
			CLOSE_LOCAL_STATE_REPAIR_COMMAND,
		);
		const result = warnings as CloseSessionResult;
		result.report = {
			status: reportStatus,
			path:
				reportStatus === "waived" || reportStatus === "missing"
					? null
					: reportRelativePath,
			summary_source: summarySource,
		};
		if (evidenceFreshness.length > 0) {
			const statuses = new Set(evidenceFreshness.map((entry) => entry.status));
			result.evidence_freshness = statuses.has("stale")
				? "stale"
				: statuses.has("unknown")
					? "unknown"
					: "fresh";
			const reason = evidenceFreshness.find((entry) => entry.reason)?.reason;
			if (reason) result.evidence_freshness_reason = reason;
		}
		if (continuation) result.continuation = continuation.session;
		else if (recoveredContinuation) result.continuation = recoveredContinuation;
		return result;
	});
	finishMeasurement(result.join("\n"));
	return result;
}
