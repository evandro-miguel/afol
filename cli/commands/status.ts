import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
	envelopeErr,
	envelopeOk,
	envelopeWithLegacyKeys,
	type ResultEnvelope,
	stringifyEnvelope,
} from "../core/envelope";
import {
	beginHotPathMeasurement,
	countHotPathOperation,
} from "../services/hot-path/instrumentation";
import {
	collectSessionIds,
	detectSessionHealth,
	loadWorkBenchIndexSnapshot,
	parseCanonicalStateBoardTasks,
} from "../services/local-state/workbench-index";
import {
	type ProjectConfigSource,
	resolveProjectPaths,
} from "../services/project/paths";
import {
	type LoadedProjectRoot,
	loadProjectRoot,
} from "../services/project/root";
import { collectGlobalStatusFindings } from "../services/status/global-findings";
import {
	type CatchupReport,
	computeCatchup,
} from "../services/workbench/catchup";
import {
	findStandaloneRecords,
	previewStandaloneRecords,
} from "../services/workbench/find-records";
import { sessionLifecycleState } from "../services/workbench/lifecycle";
import {
	defaultAllowGlobalFallback,
	resolveSession as resolveEffectiveSession,
} from "../services/workbench/session-context";
import { readSessionPlan } from "../services/workbench/session-plan";
import { sessionPaths } from "../services/workbench/session-reader";
import { inspectTaskProof } from "../services/workbench/task-proof";
import { isTerminalTaskState } from "../services/workbench/types";
import { type CommandIo, DEFAULT_IO } from "./io";
import { collectOpenWorkbenchSessions } from "./session";
import { SESSION_PROOF_COMMAND } from "./workbench/hints";

type TaskPlanSummary = {
	revision: number;
	integrity: string;
	pending: string[];
	transfers: { criterion: string; to_task: string; revision: number }[];
	omitted: number;
};

function taskPlanSummary(
	root: string,
	session: string,
	task: string,
): TaskPlanSummary | undefined {
	if (!existsSync(sessionPaths(root, session).planPath)) return undefined;
	const view = readSessionPlan(root, session);
	if (!view.revision && view.integrity === "current") return undefined;
	const pending = view.pending_criteria.filter(
		(item) => item.task_id === task && item.status === "pending",
	);
	const transfers = view.amendments.filter(
		(item) =>
			item.action === "transfer_pending_criterion" && item.from_task === task,
	);
	return {
		revision: view.revision,
		integrity: view.integrity,
		pending:
			view.integrity === "current"
				? pending.slice(0, 5).map((item) => item.criterion)
				: [],
		transfers: transfers.slice(-5).map((item) => ({
			criterion: item.criterion,
			to_task: item.to_task,
			revision: item.revision,
		})),
		omitted:
			Math.max(0, pending.length - 5) + Math.max(0, transfers.length - 5),
	};
}

type StatusSnapshot = {
	standalone?: ReturnType<typeof previewStandaloneRecords>;
	status: string;
	task: string;
	filesWritten: string[];
	validationOrChecks: string[];
	blockers: string[];
	next: string[];
	warnings: string[];
	configPath: string;
	configSource: ProjectConfigSource;
	lockPath: string;
	activeSessionPath: string;
	taskFilePath?: string;
	problemReason?: string;
	cancellationReason?: string;
	plan?: TaskPlanSummary;
	safeNextAction?: string;
	openSessions?: string[];
	openSessionsOmitted?: number;
	sessionCount?: number | null;
	sessionHealth?: string[];
	catchup: CatchupReport | undefined;
};

type StatusSessionInfo = {
	id: string;
	status: string;
	changed_files: number;
	git_changed_files_overflow: boolean;
	git_changed_files_degraded: boolean;
	freshness: CatchupReport["freshness"];
	next_step: string;
};

type StatusJsonData = {
	standalone?: ReturnType<typeof previewStandaloneRecords>;
	coordination_hint: string;
	task_action_hint?: string;
	status: string;
	task: string;
	files_written: string[];
	files_written_omitted: number;
	validation_or_checks: string[];
	validation_or_checks_omitted: number;
	blockers: string[];
	blockers_omitted: number;
	next: string[];
	next_omitted: number;
	session_count: number | null;
	session_health_warnings: string[];
	paths: {
		config: string;
		config_source: ProjectConfigSource;
		lock: string;
		active_session: string;
		task_file: string | null;
	};
	session: StatusSessionInfo | undefined;
	warnings: string[];
	problem_reason?: string;
	cancellation_reason?: string;
	plan?: TaskPlanSummary;
	safe_next_action?: string;
	open_sessions?: string[];
	open_sessions_omitted?: number;
};

const TASK_ACTION_HINT =
	"Cancelled: afol tr <task> --state abandoned -r <reason>. Waiting on input: --state problem. Task IDs and dependencies: afol ss ready -S <session>.";
const COORDINATION_HINT =
	"standalone handoffs: afol s --find <subject> (add --indexed if a records index is enabled); who writes what: afol session radar --json (advisory; inspect coverage); register: afol help session";
const COMPACT_LIST_LIMIT = 5;

const FIELD_HEADERS = [
	"STATUS",
	"TASK",
	"FILES_WRITTEN",
	"VALIDATION_OR_CHECKS",
	"BLOCKERS",
	"NEXT",
];
const TASK_STATE_PRIORITY: Record<string, number> = {
	in_progress: 0,
	problem: 1,
	implemented_untested: 2,
	tested_needs_spec_validation: 3,
	pending: 4,
	done: 50,
	moved: 60,
	abandoned: 60,
};

type TaskBoardRow = {
	taskId: string;
	state: string;
	notes: string;
};

type StatusCommandError = Error & {
	code?: number;
	errorCode?: string;
};

let computeCatchupImpl = computeCatchup;
let computeHealthImpl = computeSessionHealth;

export function setCatchupComputerForTests(
	computer: typeof computeCatchup | null,
): void {
	computeCatchupImpl = computer ?? computeCatchup;
}

export function setHealthComputerForTests(
	computer: typeof computeSessionHealth | null,
): void {
	computeHealthImpl = computer ?? computeSessionHealth;
}

function taskNotFoundError(taskId: string, session: string | null): Error {
	const error = new Error(
		`error: task-not-found task_id=${taskId}${
			session ? ` session=${session}` : ""
		}`,
	) as StatusCommandError;
	error.code = 1;
	error.errorCode = "task-not-found";
	return error;
}

function writeStatusError(
	error: unknown,
	json: boolean,
	io: CommandIo,
): number {
	const commandError = error as StatusCommandError;
	const exitCode =
		typeof commandError.code === "number" ? commandError.code : 2;
	const message = commandError.message ?? String(error);
	if (json) {
		io.stdout(
			stringifyEnvelope(
				envelopeErr(commandError.errorCode ?? "status.error", message, {
					action: "status",
					exitCode,
				}),
			),
		);
	} else {
		io.stderr(message);
	}
	return exitCode;
}

function parseStatusArgs(args: string[]): {
	find: string | null;
	owner: string | undefined;
	indexed: boolean;
	proof: boolean;
	json: boolean;
	session: string | null;
	health: boolean;
	catchup: boolean;
	taskId: string | null;
} {
	let find: string | null = null;
	let owner: string | undefined;
	let indexed = false;
	let proof = false;
	let json = false;
	let session: string | null = null;
	let health = false;
	let catchup = false;
	let taskId: string | null = null;
	const values = [...args];
	if (values[0] === "status") {
		values.shift();
	}

	for (let index = 0; index < values.length; index += 1) {
		const value = values[index];
		if (!value) {
			continue;
		}
		if (value === "--json" || value === "-j") {
			json = true;
			continue;
		}
		if (value === "--session" || value === "-S") {
			const next = values[index + 1];
			if (!next || next.startsWith("-")) {
				throw new Error("Missing value for --session in status.");
			}
			session = next;
			index += 1;
			continue;
		}
		if (value === "--proof") {
			proof = true;
			continue;
		}
		if (value === "--indexed") {
			indexed = true;
			continue;
		}
		if (value === "--scope") {
			const next = values[++index];
			if (owner || !next || next.startsWith("-"))
				throw new Error("Expected one record ID for --scope.");
			owner = next;
			continue;
		}
		if (value === "--find") {
			const next = values[++index];
			if (!next || next.startsWith("-") || find !== null)
				throw new Error("Expected one subject for --find.");
			find = next;
			continue;
		}
		if (value === "--health") {
			health = true;
			continue;
		}
		if (value === "--catchup") {
			catchup = true;
			continue;
		}
		if (value === "--task-id" || value === "-T") {
			const next = values[index + 1];
			if (!next || next.startsWith("-")) {
				throw new Error("Missing value for --task-id in status.");
			}
			taskId = next;
			index += 1;
			continue;
		}
		if (value.startsWith("-")) {
			throw new Error(`Unknown status argument: ${value}`);
		}
		if (!taskId) {
			taskId = value;
			continue;
		}
		throw new Error(`Unexpected status argument: ${value}`);
	}

	if ((find !== null || owner) && (health || catchup || taskId))
		throw new Error(
			"Standalone search accepts --scope <record-id>, -S <session>, and --json.",
		);
	if (indexed && !find) throw new Error("--indexed requires --find <subject>");
	if (proof && (!session || !taskId || find || health || catchup))
		throw new Error("--proof requires -S <session> -T <task>");
	return {
		json,
		session,
		health,
		catchup,
		taskId,
		find,
		indexed,
		proof,
		owner,
	};
}

function resultEnvelope<T extends Record<string, unknown>>(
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

function parseFrontmatter(text: string): Record<string, string> {
	const match = /^---\n([\s\S]*?)\n---/m.exec(text);
	if (!match?.[1]) {
		return {};
	}

	const frontmatter: Record<string, string> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const separatorIndex = line.indexOf(":");
		if (separatorIndex <= 0) {
			continue;
		}
		const key = line.slice(0, separatorIndex).trim();
		const value = line.slice(separatorIndex + 1).trim();
		if (!key || !value) {
			continue;
		}
		frontmatter[key] = value;
	}
	return frontmatter;
}

function normalizeList(values: string[]): string[] {
	const normalized = values
		.map((value) => value.trim())
		.filter((value) => value.length > 0 && value.toLowerCase() !== "none");
	return normalized.length > 0 ? normalized : ["none"];
}

function compactSafeAction(values: string[]): string | undefined {
	const normalized = values
		.map((value) => value.trim())
		.filter((value) => value.length > 0 && value.toLowerCase() !== "none");
	return normalized.length > 0 ? (normalized[0] ?? undefined) : undefined;
}

function compactProblemReason(
	status: string,
	boardNotes?: string,
): string | undefined {
	if (status === "problem") {
		const canonicalNote = taskReasonFromNotes(boardNotes ?? "");
		if (canonicalNote) {
			return canonicalNote;
		}
		return undefined;
	}
	if (status === "corrupt") {
		return "active session state is corrupt";
	}
	return undefined;
}

function compactSafeNextAction(next: string[]): string | undefined {
	return compactSafeAction(next);
}

function capList(values: string[]): { entries: string[]; omitted: number } {
	return {
		entries: values.slice(0, COMPACT_LIST_LIMIT),
		omitted: Math.max(0, values.length - COMPACT_LIST_LIMIT),
	};
}

function compactFieldLines(values: string[]): string[] {
	const lines = values
		.slice(0, COMPACT_LIST_LIMIT)
		.map((entry) => `- ${entry}`);
	const omitted = values.length - COMPACT_LIST_LIMIT;
	return omitted > 0 ? [...lines, `- omitted=${omitted}`] : lines;
}

function unboundNextAction(root: string): string {
	let open: string | undefined;
	try {
		for (const id of collectSessionIds(root)) {
			if (sessionLifecycleState(root, id) !== "open") continue;
			if (open) return "afol ss list";
			open = id;
		}
	} catch {
		return "afol ss list";
	}
	if (open) return `afol ss switch ${open}`;
	if (existsSync(resolveProjectPaths(root).abs.recordsDir))
		return "afol s --find <subject>";
	return 'afol qt <theme> -t "<task>" -c "<cmd>"';
}

function extractFieldList(
	content: string,
	label: "FILES_WRITTEN" | "VALIDATION_OR_CHECKS" | "BLOCKERS" | "NEXT",
): string[] {
	const lines = content.split(/\r?\n/);
	const prefix = `${label}:`;

	for (let index = 0; index < lines.length; index += 1) {
		const rawLine = lines[index];
		if (!rawLine) {
			continue;
		}
		if (!rawLine.trim().startsWith(prefix)) {
			continue;
		}

		const values: string[] = [];
		const inlineValue = rawLine.trim().slice(prefix.length).trim();
		if (inlineValue.length > 0) {
			values.push(inlineValue);
		}

		for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
			const line = lines[cursor] ?? "";
			const trimmed = line.trim();
			if (trimmed.length === 0) {
				if (values.length > 0) {
					break;
				}
				continue;
			}
			const headerName = trimmed.endsWith(":") ? trimmed.slice(0, -1) : "";
			if (FIELD_HEADERS.includes(headerName)) {
				break;
			}
			if (trimmed.startsWith("- ")) {
				const entry = trimmed.slice(2).trim();
				if (entry.length > 0) {
					values.push(entry);
				}
				continue;
			}
			if (/^[A-Z_]+:/.test(trimmed)) {
				break;
			}
			values.push(trimmed);
			break;
		}

		return normalizeList(values);
	}

	return ["none"];
}

function extractTaskId(
	content: string,
	frontmatter: Record<string, string>,
	fileName: string,
): string {
	const fromFrontmatter = frontmatter.task_id ?? frontmatter.id;
	if (fromFrontmatter && fromFrontmatter.trim().length > 0) {
		return fromFrontmatter.trim();
	}

	const fromContent = /\bT-\d+\b/.exec(content)?.[0];
	if (fromContent) {
		return fromContent;
	}

	const fromFileName = /_task_(\d+)\.md$/.exec(fileName)?.[1];
	if (fromFileName) {
		return `T-${fromFileName.padStart(2, "0")}`;
	}

	return "none";
}

function parseTaskBoardRows(
	session: string,
	path: string,
	content: string,
): TaskBoardRow[] {
	return parseCanonicalStateBoardTasks(session, path, content).tasks.map(
		(row) => ({ taskId: row.task_id, state: row.state, notes: row.notes }),
	);
}

function taskReasonFromNotes(notes: string): string | undefined {
	const encoded = Array.from(notes.matchAll(/(?:^|\s)reason=([^\s]+)/g)).at(
		-1,
	)?.[1];
	if (!encoded) {
		return undefined;
	}
	try {
		const reason = decodeURIComponent(encoded).trim();
		return reason.length > 0 ? reason : undefined;
	} catch {
		return undefined;
	}
}

function taskStatePriority(state: string): number {
	const normalized = state.trim().toLowerCase();
	return TASK_STATE_PRIORITY[normalized] ?? 10;
}

function selectTaskId(
	content: string,
	frontmatter: Record<string, string>,
	fileName: string,
	taskRows: TaskBoardRow[],
	requestedTaskId?: string | null,
): string {
	if (requestedTaskId) {
		return requestedTaskId;
	}

	const selected = [...taskRows]
		.sort((left, right) => {
			const priorityDelta =
				taskStatePriority(left.state) - taskStatePriority(right.state);
			return priorityDelta !== 0
				? priorityDelta
				: left.taskId.localeCompare(right.taskId);
		})
		.at(0);
	if (selected) {
		return selected.taskId;
	}

	return extractTaskId(content, frontmatter, fileName);
}

function pickTaskFile(
	projectRoot: string,
	activeSession: string,
	taskId?: string | null,
): string | null {
	const sessionDir = join(
		resolveProjectPaths(projectRoot).abs.wbDir,
		activeSession,
	);
	if (!existsSync(sessionDir)) {
		return null;
	}

	const taskFiles = readdirSync(sessionDir)
		.filter((name) => name.includes("_task_") && name.endsWith(".md"))
		.sort();

	if (taskFiles.length === 0) {
		return null;
	}

	if (taskId) {
		const targetTaskId = taskId.toLowerCase();
		for (const name of taskFiles) {
			const path = join(sessionDir, name);
			const content = readFileSync(path, "utf8");
			const fileTaskId = extractTaskId(
				content,
				parseFrontmatter(content),
				name,
			).toLowerCase();
			const rows = parseTaskBoardRows(activeSession, path, content);
			const hasTaskRow = rows.some(
				(row) => row.taskId.toLowerCase() === targetTaskId,
			);
			if ((rows.length === 0 && fileTaskId === targetTaskId) || hasTaskRow) {
				return path;
			}
		}
		return null;
	}

	for (const name of taskFiles) {
		const path = join(sessionDir, name);
		const content = readFileSync(path, "utf8");
		const status = parseFrontmatter(content).status?.toLowerCase();
		if (status && !isTerminalTaskState(status)) {
			return path;
		}
	}

	const first = taskFiles[0];
	return first ? join(sessionDir, first) : null;
}

function computeSessionHealth(
	projectRoot: string,
	workbenchSnapshot = loadWorkBenchIndexSnapshot(projectRoot),
): {
	sessionCount: number | null;
	sessionHealth: string[];
} {
	try {
		const sessions =
			workbenchSnapshot?.sessions ?? collectSessionIds(projectRoot);
		const warnings = detectSessionHealth(
			projectRoot,
			workbenchSnapshot ? { workbenchSnapshot } : {},
		);
		return {
			sessionCount: sessions.length,
			sessionHealth: warnings.map((w) => w.message),
		};
	} catch {
		return {
			sessionCount: null,
			sessionHealth: ["unavailable: session health collection failed"],
		};
	}
}

function defaultSessionCount(
	projectRoot: string,
	workbenchSnapshot = loadWorkBenchIndexSnapshot(projectRoot),
): number {
	return workbenchSnapshot?.sessions.length ?? 0;
}

function mergeStatusEntries(current: string[], additions: string[]): string[] {
	return normalizeList([...current, ...additions]);
}

function formatFreshness(report: CatchupReport): string {
	const changedFiles = report.git_changed_files.length;
	if (
		!report.git_changed_files_degraded &&
		!report.freshness.findings_stale &&
		!report.freshness.log_behind_diff &&
		changedFiles === 0
	) {
		return "freshness: ok";
	}

	return `freshness: findings_stale=${report.freshness.findings_stale ? "yes" : "no"} log_behind_diff=${report.freshness.log_behind_diff ? "yes" : "no"} changed_files=${changedFiles} degraded=${report.git_changed_files_degraded ? "yes" : "no"} overflow=${report.git_changed_files_overflow ? "yes" : "no"} next=${JSON.stringify(report.next_step)}`;
}

function readStatusSnapshot(
	projectRoot: string,
	freshnessSession: string | null,
	taskId: string | null,
	includeHealthFindings: boolean,
	includeCatchup: boolean,
	loadedProject?: LoadedProjectRoot,
): StatusSnapshot {
	let project: LoadedProjectRoot;
	if (loadedProject) {
		project = loadedProject;
	} else {
		const loaded = loadProjectRoot(projectRoot);
		if (!loaded.ok) {
			const error = new Error(loaded.error.message);
			(error as Error & { code?: number }).code = loaded.error.code;
			throw error;
		}
		project = loaded.value;
	}

	const projectPaths = resolveProjectPaths(project.root);
	const lockPath = projectPaths.abs.lockFile;
	const activeSessionPath = projectPaths.abs.activeSessionFile;
	const workbenchSnapshot = loadWorkBenchIndexSnapshot(project.root);

	let healthInfo: Pick<StatusSnapshot, "sessionCount" | "sessionHealth"> = {
		sessionCount: defaultSessionCount(project.root, workbenchSnapshot),
	};
	if (includeHealthFindings) {
		try {
			countHotPathOperation("status.health");
			healthInfo = computeHealthImpl(project.root, workbenchSnapshot);
		} catch {
			healthInfo = {
				sessionCount: null,
				sessionHealth: ["unavailable: session health collection failed"],
			};
		}
	}
	const globalFindings = includeHealthFindings
		? collectGlobalStatusFindings(project.root)
		: [];
	const warnings = globalFindings.map((finding) =>
		finding.next
			? `${finding.validation} (next: ${finding.next})`
			: finding.validation,
	);
	const selectedSession =
		resolveEffectiveSession(project.root, {
			...(freshnessSession ? { explicit: freshnessSession } : {}),
			allowGlobalFallback: defaultAllowGlobalFallback(),
		})?.session ?? null;
	const catchupSession = selectedSession;
	const catchupReport = includeCatchup
		? (() => {
				countHotPathOperation("status.catchup");
				return catchupSession
					? computeCatchupImpl(project.root, { session: catchupSession })
					: computeCatchupImpl(project.root, {});
			})()
		: undefined;

	if (!selectedSession) {
		if (taskId) {
			throw taskNotFoundError(taskId, null);
		}
		const openSessions = (() => {
			try {
				return collectOpenWorkbenchSessions(project.root);
			} catch {
				return [];
			}
		})();
		const visibleOpenSessions = openSessions.slice(0, COMPACT_LIST_LIMIT);
		return {
			status: "none",
			task: "none",
			safeNextAction: unboundNextAction(project.root),
			filesWritten: ["none"],
			validationOrChecks: mergeStatusEntries(["none"], []),
			blockers: ["none"],
			next: mergeStatusEntries(["none"], []),
			warnings,
			...(openSessions.length > 1
				? {
						openSessions: visibleOpenSessions,
						openSessionsOmitted:
							openSessions.length - visibleOpenSessions.length,
					}
				: {}),
			configPath: project.configPath,
			configSource: project.configSource,
			lockPath,
			activeSessionPath,
			...healthInfo,
			catchup: catchupReport,
		};
	}

	const taskFilePath = pickTaskFile(project.root, selectedSession, taskId);
	if (!taskFilePath) {
		if (taskId) {
			throw taskNotFoundError(taskId, selectedSession);
		}
		const status =
			sessionLifecycleState(project.root, selectedSession) === "corrupt"
				? "corrupt"
				: "none";
		const problemReason = compactProblemReason(status);
		const safeNextAction = compactSafeNextAction(["none"]);
		return {
			status,
			task: "none",
			filesWritten: ["none"],
			validationOrChecks: mergeStatusEntries(["none"], []),
			blockers: ["missing canonical task file"],
			next: mergeStatusEntries(["none"], []),
			warnings,
			...(problemReason ? { problemReason } : {}),
			...(safeNextAction ? { safeNextAction } : {}),
			configPath: project.configPath,
			configSource: project.configSource,
			lockPath,
			activeSessionPath,
			...healthInfo,
			catchup: catchupReport,
		};
	}

	const content = readFileSync(taskFilePath, "utf8");
	const frontmatter = parseFrontmatter(content);
	const fileName = taskFilePath.split("/").at(-1) ?? "";
	const rows = parseTaskBoardRows(selectedSession, taskFilePath, content);
	const task = selectTaskId(content, frontmatter, fileName, rows, taskId);
	const row = rows.find((entry) => entry.taskId === task);
	const status = row?.state ?? frontmatter.status?.trim() ?? "none";
	const taskRowNotes = row?.notes;
	const cancellationReason =
		status === "abandoned" && taskRowNotes
			? taskReasonFromNotes(taskRowNotes)
			: undefined;
	let plan: TaskPlanSummary | undefined;
	if (taskId) {
		try {
			plan = taskPlanSummary(project.root, selectedSession, task);
		} catch {
			warnings.push(
				"Session plan unavailable; inspect afol session plan show -S " +
					selectedSession,
			);
		}
	}
	const problemReason = compactProblemReason(status, taskRowNotes);
	const safeNextAction = compactSafeNextAction(
		extractFieldList(content, "NEXT"),
	);

	return {
		status,
		task,
		filesWritten: extractFieldList(content, "FILES_WRITTEN"),
		validationOrChecks: mergeStatusEntries(
			extractFieldList(content, "VALIDATION_OR_CHECKS"),
			[],
		),
		blockers: extractFieldList(content, "BLOCKERS"),
		warnings,
		next: mergeStatusEntries(extractFieldList(content, "NEXT"), []),
		...(plan ? { plan } : {}),
		...(cancellationReason ? { cancellationReason } : {}),
		...(problemReason ? { problemReason } : {}),
		...(safeNextAction ? { safeNextAction } : {}),
		configPath: project.configPath,
		configSource: project.configSource,
		lockPath,
		activeSessionPath,
		taskFilePath,
		...healthInfo,
		catchup: catchupReport,
	};
}

function formatCompact(snapshot: StatusSnapshot): string {
	const lines = [
		`STATUS: ${snapshot.status}`,
		`TASK: ${snapshot.task}`,
		"FILES_WRITTEN:",
		...compactFieldLines(snapshot.filesWritten),
		"VALIDATION_OR_CHECKS:",
		...compactFieldLines(snapshot.validationOrChecks),
		"BLOCKERS:",
		...compactFieldLines(snapshot.blockers),
		"NEXT:",
		...compactFieldLines(snapshot.next),
	];
	if (snapshot.plan) {
		lines.push(
			`PLAN: revision=${snapshot.plan.revision} integrity=${snapshot.plan.integrity} omitted=${snapshot.plan.omitted}`,
			...snapshot.plan.pending.map((criterion) => `PENDING: ${criterion}`),
			...snapshot.plan.transfers.map(
				(item) =>
					`TRANSFER r${item.revision}: ${item.criterion} -> ${item.to_task}`,
			),
		);
	}
	if (snapshot.cancellationReason)
		lines.push(`CANCELLATION_REASON: ${snapshot.cancellationReason}`);
	if (snapshot.problemReason) {
		lines.push(`PROBLEM_REASON: ${snapshot.problemReason}`);
	}
	if (snapshot.safeNextAction) {
		lines.push(`SAFE_NEXT_ACTION: ${snapshot.safeNextAction}`);
	}
	if (snapshot.openSessions && snapshot.openSessions.length > 0) {
		const visible = snapshot.openSessions.join(", ");
		const omitted = snapshot.openSessionsOmitted ?? 0;
		lines.push(
			omitted > 0
				? `OPEN_SESSIONS: ${visible} (omitted=${omitted})`
				: `OPEN_SESSIONS: ${visible}`,
		);
	}
	if (snapshot.warnings.length > 0) {
		lines.push("WARNINGS:");
		for (const warning of snapshot.warnings) {
			lines.push(`- ${warning}`);
		}
	}

	if (snapshot.sessionCount !== undefined) {
		if (snapshot.sessionCount === null) {
			lines.push("SESSIONS: unavailable");
		} else {
			lines.push(`SESSIONS: ${snapshot.sessionCount}`);
		}
		if (snapshot.sessionHealth && snapshot.sessionHealth.length > 0) {
			lines.push("SESSION_HEALTH_WARNINGS:");
			for (const warning of snapshot.sessionHealth) {
				lines.push(`  - ${warning}`);
			}
		}
	}

	if (snapshot.catchup) {
		lines.push(formatFreshness(snapshot.catchup));
	}

	return lines.join("\n");
}

export function runStatusCommand(
	projectRoot: string,
	args: string[],
	io: CommandIo = DEFAULT_IO,
	loadedProject?: LoadedProjectRoot,
): number {
	const finishMeasurement = beginHotPathMeasurement("status");
	let parsed: ReturnType<typeof parseStatusArgs>;
	try {
		parsed = parseStatusArgs(args);
	} catch (error) {
		return writeStatusError(
			error,
			args.includes("--json") || args.includes("-j"),
			io,
		);
	}

	let snapshot: StatusSnapshot;
	try {
		if (parsed.proof && parsed.session && parsed.taskId) {
			const data = inspectTaskProof(projectRoot, parsed.session, parsed.taskId);
			const output = parsed.json
				? stringifyEnvelope(envelopeOk(data, { action: "status.proof" }))
				: [
						`HISTORICAL STATE: ${data.historical_state}; proofs=${data.proofs.length}; omitted=${data.omitted}`,
						...data.proofs.map(
							(p) => `${p.evidence_id} ${p.availability} ${p.path}`,
						),
					].join("\n");
			io.stdout(output);
			finishMeasurement(output);
			return 0;
		}
		const wantRecords = !parsed.health && !parsed.catchup && !parsed.taskId;
		const recordsExist =
			wantRecords &&
			existsSync(resolveProjectPaths(projectRoot).abs.recordsDir);
		const session =
			parsed.session ??
			(parsed.find === null && !parsed.owner && recordsExist
				? resolveEffectiveSession(projectRoot, { allowGlobalFallback: false })
						?.session
				: undefined);
		const scope = {
			...(parsed.owner ? { owner: parsed.owner } : {}),
			...(session ? { session } : {}),
		};
		if (parsed.find !== null) {
			const result = findStandaloneRecords(
				projectRoot,
				parsed.find,
				parsed.indexed,
				scope,
			);
			const retryHint =
				!parsed.indexed &&
				result.coverage === "partial" &&
				!result.matches.length
					? "If a records index is enabled, retry with --indexed: afol s --find <subject> --indexed"
					: undefined;
			const sessionProofHint =
				!scope.owner && result.matches.length === 0
					? `Session evidence is separate. List sessions with afol ss -j, then inspect with ${SESSION_PROOF_COMMAND}.`
					: undefined;
			const output = parsed.json
				? stringifyEnvelope(
						envelopeOk(
							{
								...result,
								retry_hint: retryHint,
								session_proof_hint: sessionProofHint,
							},
							{ action: "status.find", exitCode: 0 },
						),
					)
				: [
						`STANDALONE RECORDS: ${result.matches.length} match(es); coverage=${result.coverage}`,
						...result.matches.map(
							(hit) =>
								`${hit.record} [${hit.state}, ${hit.kind}] ${hit.artifact} — ${hit.excerpt}`,
						),
						...(retryHint ? [retryHint] : []),
						...(sessionProofHint ? [sessionProofHint] : []),
						...(result.coverage === "partial"
							? ["For further inspection: afol evolve artifacts --records"]
							: []),
					].join("\n");
			io.stdout(output);
			finishMeasurement(output);
			return 0;
		}
		snapshot = readStatusSnapshot(
			projectRoot,
			parsed.session,
			parsed.taskId,
			parsed.health,
			parsed.catchup,
			loadedProject,
		);
		if (wantRecords && (recordsExist || parsed.owner)) {
			let preview: ReturnType<typeof previewStandaloneRecords> | undefined;
			try {
				preview = previewStandaloneRecords(projectRoot, scope);
			} catch (error) {
				// The records preview is advisory; session status must still report.
				const recordsDir = relative(
					projectRoot,
					resolveProjectPaths(projectRoot).abs.recordsDir,
				).replaceAll("\\", "/");
				const code = (error as NodeJS.ErrnoException).code;
				snapshot.warnings.push(
					`Standalone records preview unavailable for ${recordsDir}${code ? ` (${code})` : ""}; inspect it, then retry afol s --find <subject>.`,
				);
			}
			if (
				preview?.matches.length === 1 &&
				snapshot.safeNextAction === "afol s --find <subject>"
			)
				snapshot.safeNextAction = `afol s --scope ${preview.matches[0]?.record}`;
			if (
				preview &&
				(preview.matches.length ||
					preview.coverage === "partial" ||
					parsed.owner ||
					parsed.session)
			)
				snapshot.standalone = preview;
		}
	} catch (error) {
		return writeStatusError(error, parsed.json, io);
	}

	if (parsed.json) {
		const filesWritten = capList(snapshot.filesWritten);
		const validationOrChecks = capList(snapshot.validationOrChecks);
		const blockers = capList(snapshot.blockers);
		const next = capList(snapshot.next);
		const data: StatusJsonData = {
			coordination_hint: COORDINATION_HINT,
			...(snapshot.standalone ? { standalone: snapshot.standalone } : {}),
			...(snapshot.task !== "none"
				? { task_action_hint: TASK_ACTION_HINT }
				: {}),
			status: snapshot.status,
			task: snapshot.task,
			files_written: filesWritten.entries,
			files_written_omitted: filesWritten.omitted,
			validation_or_checks: validationOrChecks.entries,
			validation_or_checks_omitted: validationOrChecks.omitted,
			warnings: snapshot.warnings,
			blockers: blockers.entries,
			blockers_omitted: blockers.omitted,
			next: next.entries,
			next_omitted: next.omitted,
			session_count: snapshot.sessionCount ?? null,
			session_health_warnings: snapshot.sessionHealth ?? [],
			paths: {
				config: snapshot.configPath,
				config_source: snapshot.configSource,
				lock: snapshot.lockPath,
				active_session: snapshot.activeSessionPath,
				task_file: snapshot.taskFilePath ?? null,
			},
			session: snapshot.catchup
				? {
						id: snapshot.catchup.session ?? "none",
						status: snapshot.catchup.session_status,
						changed_files: snapshot.catchup.git_changed_files.length,
						git_changed_files_overflow:
							snapshot.catchup.git_changed_files_overflow,
						git_changed_files_degraded:
							snapshot.catchup.git_changed_files_degraded,
						freshness: snapshot.catchup.freshness,
						next_step: snapshot.catchup.next_step,
					}
				: undefined,
		};
		if (snapshot.plan) data.plan = snapshot.plan;
		if (snapshot.cancellationReason)
			data.cancellation_reason = snapshot.cancellationReason;
		if (snapshot.problemReason) {
			data.problem_reason = snapshot.problemReason;
		}
		if (snapshot.safeNextAction) {
			data.safe_next_action = snapshot.safeNextAction;
		}
		if (snapshot.openSessions) {
			data.open_sessions = snapshot.openSessions;
			data.open_sessions_omitted = snapshot.openSessionsOmitted ?? 0;
		}

		const output = stringifyEnvelope(
			envelopeWithLegacyKeys(resultEnvelope(data, "status", 0), [
				"status",
				"task",
				"warnings",
				"files_written",
				"validation_or_checks",
				"blockers",
				"next",
				"problem_reason",
				"safe_next_action",
				"session_count",
				"session_health_warnings",
				"paths",
			]),
		);
		io.stdout(output);
		finishMeasurement(output);
		return 0;
	}

	const output = [
		formatCompact(snapshot),
		...(snapshot.standalone
			? [
					`STANDALONE: ${snapshot.standalone.outcome}; coverage=${snapshot.standalone.coverage}`,
					...snapshot.standalone.matches.map(
						(hit) =>
							`${hit.record} [${hit.state}, ${hit.kind}] ${hit.artifact} — ${hit.excerpt}`,
					),
				]
			: []),
		`COORDINATION: ${COORDINATION_HINT}`,
		...(snapshot.task !== "none" ? [TASK_ACTION_HINT] : []),
	].join("\n");
	io.stdout(output);
	finishMeasurement(output);
	return 0;
}
