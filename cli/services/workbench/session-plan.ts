import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { atomicWriteText } from "../io/atomic";
import {
	assertSafeSourceFile,
	readBoundedSourceFile,
	validateBoundedSourceText,
} from "../io/safe-source";
import { withSessionLock } from "../io/session-lock";
import { parseCanonicalStateBoardTasks } from "../local-state/workbench-index";
import {
	parseTaskDocument,
	parseTaskLifecycleState,
} from "./session-lifecycle-state";
import { parseEvidenceEntries, sessionPaths } from "./session-reader";
import { type EvidenceEntry, isTerminalTaskState } from "./types";
import { evidenceResultIsSuccess, isNoopExecutionCommand } from "./verify";

const MAX_PLAN_BYTES = 1_000_000;
const MAX_PLAN_LINES = 20_000;
const MAX_PLAN_CANDIDATES = 20_000;
const MAX_EVIDENCE_BYTES = 10_000_000;
const MAX_EVIDENCE_LINES = 100_000;
const MAX_EVIDENCE_CANDIDATES = 100_000;
const TASK_ID_RE = /^T-\d{2,3}$/;
const HASH_RE = /^[a-f0-9]{64}$/i;
const HISTORY_OPEN = "<!-- afol:session-plan-history:v1 -->";
const HISTORY_ENTRY = "<!-- afol:session-plan-amendment:v1 ";
const HISTORY_CLOSE = "<!-- /afol:session-plan-history:v1 -->";
const PENDING_CRITERIA_HEADING = "## Pending Criteria";

export type SessionPlanErrorCode =
	| "invalid"
	| "conflict"
	| "not_found"
	| "closed"
	| "task_not_found"
	| "task_not_open"
	| "criterion_not_found";

export class SessionPlanError extends Error {
	readonly code: SessionPlanErrorCode;

	constructor(code: SessionPlanErrorCode, message: string) {
		super(message);
		this.name = "SessionPlanError";
		this.code = code;
	}
}

export type SessionPlanCriterion = {
	task_id: string;
	criterion: string;
	status: "pending" | "complete";
};

export type SessionPlanAmendment = {
	revision: number;
	previous_hash: string;
	previous_body_hash: string;
	body_hash: string;
	request_hash: string;
	action:
		| "add_pending_criterion"
		| "transfer_pending_criterion"
		| "accept_pending_criterion";
	criterion: string;
	from_task: string | null;
	to_task: string;
	evidence_id?: string;
	recorded_at: string;
};

export type SessionPlanView = {
	session: string;
	session_status: "open" | "closed";
	plan_hash: string;
	revision: number;
	integrity: "current" | "diverged";
	pending_criteria: SessionPlanCriterion[];
	amendments: SessionPlanAmendment[];
};

export type TransferPendingCriterionInput = {
	session: string;
	criterion: string;
	fromTask: string;
	toTask: string;
	expectedPreviousHash: string;
};

export type AddPendingCriterionInput = {
	session: string;
	criterion: string;
	toTask: string;
	expectedPreviousHash: string;
};

export type AcceptPendingCriterionInput = {
	session: string;
	criterion: string;
	toTask: string;
	evidenceId: string;
	expectedPreviousHash: string;
};

type SessionPlanAmendmentInput =
	| ({ operation: "add" } & AddPendingCriterionInput)
	| ({ operation: "transfer" } & TransferPendingCriterionInput)
	| ({ operation: "accept" } & AcceptPendingCriterionInput);

export type TransferPendingCriterionResult = SessionPlanView & {
	status: "amended" | "replayed";
	evidence_written: false;
};

type PlanHistory = {
	body: string;
	newline: "\n" | "\r\n";
	amendments: SessionPlanAmendment[];
	integrity: "current" | "diverged";
};

type SessionSource = {
	session: string;
	planPath: string;
	taskPath: string;
	evidencePath: string;
	plan: string;
	task: string;
	evidence: string | null;
	planHash: string;
	taskHash: string;
	evidenceHash: string | null;
	sessionStatus: "open" | "closed";
	tasks: Map<string, { state: string; attempt: number }>;
	planHistory: PlanHistory;
};

type PlanLine = {
	text: string;
	start: number;
	contentEnd: number;
};

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function planBodyFingerprint(body: string): string {
	const document = parseTaskDocument(body, "session plan");
	if (document.kind === "legacy") {
		return sha256(JSON.stringify({ frontmatter: [], content: body }));
	}
	const stableLines = document.lines.filter(
		(line) =>
			!/^\s*(?:doc_type|id|session_id|created_at|status|updated_at|closed_at)\s*:/.test(
				line,
			),
	);
	return sha256(
		JSON.stringify({
			frontmatter: stableLines,
			content: document.suffix.replace(/^(?:\r?\n)+/, ""),
		}),
	);
}

function conflict(message: string): never {
	throw new SessionPlanError("conflict", message);
}

function hasControlCharacters(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

function readSessionSource(
	root: string,
	session: string,
	includeEvidence = false,
): SessionSource {
	const paths = sessionPaths(root, session);
	if (!existsSync(paths.sessionDir)) {
		throw new SessionPlanError("not_found", `session not found: ${session}`);
	}
	const task = readBoundedSourceFile(paths.taskPath, "session task", {
		maxBytes: MAX_PLAN_BYTES,
		maxLines: MAX_PLAN_LINES,
		maxCandidates: MAX_PLAN_CANDIDATES,
	});
	if (task === null) {
		throw new SessionPlanError(
			"not_found",
			`session task not found: ${session}`,
		);
	}
	const taskState = parseTaskLifecycleState(task, paths.taskPath, session);
	const parsedBoard = parseCanonicalStateBoardTasks(
		session,
		paths.taskPath,
		task,
	);
	if (parsedBoard.malformed) {
		conflict(`session task State Board is malformed: ${session}`);
	}
	const tasks = new Map<string, { state: string; attempt: number }>();
	for (const row of parsedBoard.tasks) {
		if (tasks.has(row.task_id)) {
			conflict(`duplicate task id in session State Board: ${row.task_id}`);
		}
		const attemptMatch = row.notes.match(/(?:^|\s)attempt=(\d+)(?=\s|$)/);
		tasks.set(row.task_id, {
			state: row.state,
			attempt: Number.parseInt(attemptMatch?.[1] ?? "0", 10),
		});
	}

	const plan = readBoundedSourceFile(paths.planPath, "session plan", {
		maxBytes: MAX_PLAN_BYTES,
		maxLines: MAX_PLAN_LINES,
		maxCandidates: MAX_PLAN_CANDIDATES,
	});
	if (plan === null) {
		throw new SessionPlanError(
			"not_found",
			`session plan not found: ${session}`,
		);
	}
	const evidence = includeEvidence
		? readBoundedSourceFile(paths.evidencePath, "session evidence ledger", {
				maxBytes: MAX_EVIDENCE_BYTES,
				maxLines: MAX_EVIDENCE_LINES,
				maxCandidates: MAX_EVIDENCE_CANDIDATES,
			})
		: null;
	const planHistory = parsePlanHistory(plan);
	return {
		session,
		planPath: paths.planPath,
		taskPath: paths.taskPath,
		evidencePath: paths.evidencePath,
		plan,
		task,
		evidence,
		planHash: sha256(plan),
		taskHash: sha256(task),
		evidenceHash: includeEvidence ? sha256(evidence ?? "") : null,
		sessionStatus: taskState.kind,
		tasks,
		planHistory,
	};
}

function parsePlanHistory(plan: string): PlanHistory {
	const newline: "\n" | "\r\n" = plan.includes("\r\n") ? "\r\n" : "\n";
	const markerIndex = plan.indexOf(HISTORY_OPEN);
	if (markerIndex < 0) {
		return {
			body: plan,
			newline,
			amendments: [],
			integrity: "current",
		};
	}
	if (
		plan.indexOf(HISTORY_OPEN, markerIndex + HISTORY_OPEN.length) >= 0 ||
		(markerIndex > 0 && plan[markerIndex - 1] !== "\n")
	) {
		conflict("session plan amendment history is malformed");
	}
	const closeIndex = plan.indexOf(
		HISTORY_CLOSE,
		markerIndex + HISTORY_OPEN.length,
	);
	if (
		closeIndex < 0 ||
		plan.indexOf(HISTORY_CLOSE, closeIndex + HISTORY_CLOSE.length) >= 0 ||
		plan.slice(closeIndex + HISTORY_CLOSE.length).trim() !== ""
	) {
		conflict("session plan amendment history is malformed");
	}
	const block = plan.slice(markerIndex + HISTORY_OPEN.length, closeIndex);
	const rows = block
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const amendments: SessionPlanAmendment[] = [];
	const requestHashes = new Set<string>();
	for (const row of rows) {
		if (!row.startsWith(HISTORY_ENTRY) || !row.endsWith(" -->")) {
			conflict("session plan amendment history is malformed");
		}
		const json = row.slice(HISTORY_ENTRY.length, -4);
		let parsed: unknown;
		try {
			parsed = JSON.parse(json);
		} catch {
			conflict("session plan amendment history is malformed");
		}
		const entry = parseHistoryEntry(parsed);
		if (entry.revision !== amendments.length + 1) {
			conflict("session plan amendment history has a revision gap");
		}
		if (requestHashes.has(entry.request_hash)) {
			conflict("session plan amendment history repeats a request");
		}
		if (
			amendments.length > 0 &&
			entry.previous_body_hash !== amendments.at(-1)?.body_hash
		) {
			conflict("session plan amendment history hash chain is malformed");
		}
		requestHashes.add(entry.request_hash);
		amendments.push(entry);
	}
	const body = plan.slice(0, markerIndex);
	const integrity =
		amendments.length === 0 ||
		planBodyFingerprint(body) === amendments.at(-1)?.body_hash
			? "current"
			: "diverged";
	return { body, newline, amendments, integrity };
}

function parseHistoryEntry(input: unknown): SessionPlanAmendment {
	if (input === null || typeof input !== "object" || Array.isArray(input)) {
		conflict("session plan amendment history is malformed");
	}
	const value = input as Record<string, unknown>;
	const validHash = (candidate: unknown): candidate is string =>
		typeof candidate === "string" && HASH_RE.test(candidate);
	if (
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 1 ||
		!validHash(value.previous_hash) ||
		!validHash(value.previous_body_hash) ||
		!validHash(value.body_hash) ||
		!validHash(value.request_hash) ||
		(value.action !== "add_pending_criterion" &&
			value.action !== "transfer_pending_criterion" &&
			value.action !== "accept_pending_criterion") ||
		typeof value.criterion !== "string" ||
		value.criterion.trim() !== value.criterion ||
		!TASK_ID_RE.test(String(value.to_task)) ||
		(value.action === "add_pending_criterion" ||
		value.action === "accept_pending_criterion"
			? value.from_task !== null
			: !TASK_ID_RE.test(String(value.from_task)) ||
				value.from_task === value.to_task) ||
		(value.action === "accept_pending_criterion"
			? typeof value.evidence_id !== "string" || value.evidence_id.trim() === ""
			: value.evidence_id !== undefined) ||
		typeof value.recorded_at !== "string" ||
		!Number.isFinite(Date.parse(value.recorded_at))
	) {
		conflict("session plan amendment history is malformed");
	}
	return {
		revision: value.revision as number,
		previous_hash: value.previous_hash,
		previous_body_hash: value.previous_body_hash,
		body_hash: value.body_hash,
		request_hash: value.request_hash,
		action: value.action,
		criterion: value.criterion,
		from_task: typeof value.from_task === "string" ? value.from_task : null,
		to_task: String(value.to_task),
		...(typeof value.evidence_id === "string"
			? { evidence_id: value.evidence_id }
			: {}),
		recorded_at: value.recorded_at,
	};
}

function planLines(body: string): PlanLine[] {
	const lines: PlanLine[] = [];
	const segments = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	let start = 0;
	for (const segment of segments) {
		const withoutEnding = segment.replace(/\r?\n$/, "");
		lines.push({
			text: withoutEnding,
			start,
			contentEnd: start + withoutEnding.length,
		});
		start += segment.length;
	}
	return lines;
}

function criteriaSection(body: string): {
	lines: PlanLine[];
	start: number;
	end: number;
} {
	const lines = planLines(body);
	const headings = lines
		.map((line, index) => ({ line: line.text.trim(), index }))
		.filter((entry) => /^#{1,2}\s/.test(entry.line));
	const matches = headings.filter(
		(entry) => entry.line === PENDING_CRITERIA_HEADING,
	);
	if (matches.length !== 1) {
		conflict(
			matches.length === 0
				? `session plan needs a ${PENDING_CRITERIA_HEADING} section`
				: `session plan has duplicate ${PENDING_CRITERIA_HEADING} sections`,
		);
	}
	const start = matches[0]?.index ?? -1;
	const nextHeading = headings.find((entry) => entry.index > start);
	return { lines, start, end: nextHeading?.index ?? lines.length };
}

function optionalCriteriaSection(body: string): {
	lines: PlanLine[];
	start: number;
	end: number;
} | null {
	const lines = planLines(body);
	const headings = lines
		.map((line, index) => ({ line: line.text.trim(), index }))
		.filter((entry) => /^#{1,2}\s/.test(entry.line));
	const matches = headings.filter(
		(entry) => entry.line === PENDING_CRITERIA_HEADING,
	);
	if (matches.length > 1) {
		conflict(`session plan has duplicate ${PENDING_CRITERIA_HEADING} sections`);
	}
	if (matches.length === 0) return null;
	const start = matches[0]?.index ?? -1;
	const end =
		headings.find((entry) => entry.index > start)?.index ?? lines.length;
	return { lines, start, end };
}

function criteriaInPlan(body: string): SessionPlanCriterion[] {
	const section = optionalCriteriaSection(body);
	if (!section) return [];
	const criteria: SessionPlanCriterion[] = [];
	for (const line of section.lines.slice(section.start + 1, section.end)) {
		const match = line.text.match(/^\s*- \[([ xX])\] (T-\d{2,3}): (.+)$/);
		if (!match?.[1] || !match[2] || !match[3]) continue;
		criteria.push({
			task_id: match[2],
			criterion: match[3],
			status: match[1].toLowerCase() === " " ? "pending" : "complete",
		});
	}
	return criteria;
}

function pendingCriteria(body: string): SessionPlanCriterion[] {
	return criteriaInPlan(body).filter((entry) => entry.status === "pending");
}

function viewFor(session: string, source: SessionSource): SessionPlanView {
	return {
		session,
		session_status: source.sessionStatus,
		plan_hash: source.planHash,
		revision: source.planHistory.amendments.length,
		integrity: source.planHistory.integrity,
		pending_criteria: pendingCriteria(source.planHistory.body),
		amendments: source.planHistory.amendments,
	};
}

export function readSessionPlan(
	root: string,
	session: string,
): SessionPlanView {
	const source = readSessionSource(root, session);
	const currentPlan = readBoundedSourceFile(source.planPath, "session plan", {
		maxBytes: MAX_PLAN_BYTES,
		maxLines: MAX_PLAN_LINES,
		maxCandidates: MAX_PLAN_CANDIDATES,
	});
	const currentTask = readBoundedSourceFile(source.taskPath, "session task", {
		maxBytes: MAX_PLAN_BYTES,
		maxLines: MAX_PLAN_LINES,
		maxCandidates: MAX_PLAN_CANDIDATES,
	});
	if (
		currentPlan === null ||
		sha256(currentPlan) !== source.planHash ||
		currentTask === null ||
		sha256(currentTask) !== source.taskHash
	) {
		conflict("session plan or task file changed while the snapshot was read");
	}
	return viewFor(session, source);
}

/** Parse pending completion criteria from canonical plan text without I/O. */
export function planCriteriaForCompletion(planText: string): {
	integrity: string;
	pending_criteria: SessionPlanCriterion[];
} {
	const history = parsePlanHistory(planText);
	return {
		integrity: history.integrity,
		pending_criteria: pendingCriteria(history.body),
	};
}

function validateAmendmentInput(input: SessionPlanAmendmentInput): void {
	if (!TASK_ID_RE.test(input.toTask)) {
		throw new SessionPlanError(
			"invalid",
			"--to-task must be an id such as T-01.",
		);
	}
	if (
		input.operation === "transfer" &&
		(!TASK_ID_RE.test(input.fromTask) || input.fromTask === input.toTask)
	) {
		throw new SessionPlanError(
			"invalid",
			"--from-task and --to-task must be different existing task ids such as T-01.",
		);
	}
	if (
		input.criterion.length === 0 ||
		input.criterion !== input.criterion.trim() ||
		input.criterion.length > 200 ||
		hasControlCharacters(input.criterion)
	) {
		throw new SessionPlanError(
			"invalid",
			"--criterion must be 1-200 printable characters with no outer whitespace.",
		);
	}
	if (
		input.operation === "accept" &&
		(input.evidenceId.length === 0 ||
			input.evidenceId !== input.evidenceId.trim() ||
			input.evidenceId.length > 200 ||
			hasControlCharacters(input.evidenceId))
	) {
		throw new SessionPlanError(
			"invalid",
			"--evidence must be an existing receipt id with no outer whitespace.",
		);
	}
	if (!HASH_RE.test(input.expectedPreviousHash)) {
		throw new SessionPlanError(
			"invalid",
			"--expected-previous-hash must be a 64-character SHA-256 hash.",
		);
	}
}

function requestHash(input: SessionPlanAmendmentInput): string {
	const operation =
		input.operation === "add"
			? "add_pending_criterion"
			: input.operation === "transfer"
				? "transfer_pending_criterion"
				: "accept_pending_criterion";
	return sha256(
		JSON.stringify({
			action: operation,
			expected_previous_hash: input.expectedPreviousHash.toLowerCase(),
			criterion: input.criterion,
			from_task: input.operation === "transfer" ? input.fromTask : null,
			to_task: input.toTask,
			...(input.operation === "accept"
				? { evidence_id: input.evidenceId }
				: {}),
		}),
	);
}

function replaceCriterionTask(
	body: string,
	criterion: string,
	fromTask: string,
	toTask: string,
): string {
	const section = criteriaSection(body);
	const found: Array<{ line: PlanLine; state: string; taskId: string }> = [];
	for (const line of section.lines.slice(section.start + 1, section.end)) {
		const match = line.text.match(/^\s*- \[([ xX])\] (T-\d{2,3}): (.+)$/);
		if (match?.[1] && match[2] && match[3] === criterion) {
			found.push({ line, state: match[1], taskId: match[2] });
		}
	}
	if (found.length === 0) {
		throw new SessionPlanError(
			"criterion_not_found",
			`pending criterion not found: ${criterion}`,
		);
	}
	if (found.length > 1) {
		conflict(`criterion name is ambiguous in the plan: ${criterion}`);
	}
	const item = found[0];
	if (!item) conflict("pending criterion could not be selected");
	if (item.state.toLowerCase() !== " ") {
		conflict(
			`criterion is already complete and cannot be transferred: ${criterion}`,
		);
	}
	if (item.taskId !== fromTask) {
		conflict(
			`criterion belongs to ${item.taskId}, expected source task ${fromTask}`,
		);
	}
	const taskPrefix = new RegExp(`^(\\s*- \\[ \\] )${fromTask}(: )`);
	const nextLine = item.line.text.replace(taskPrefix, `$1${toTask}$2`);
	if (nextLine === item.line.text) {
		conflict(`pending criterion task marker is malformed: ${criterion}`);
	}
	return `${body.slice(0, item.line.start)}${nextLine}${body.slice(item.line.contentEnd)}`;
}

function acceptPendingCriterion(
	body: string,
	criterion: string,
	taskId: string,
): string {
	const section = criteriaSection(body);
	const found: Array<{ line: PlanLine; state: string; taskId: string }> = [];
	for (const line of section.lines.slice(section.start + 1, section.end)) {
		const match = line.text.match(/^\s*- \[([ xX])\] (T-\d{2,3}): (.+)$/);
		if (match?.[1] && match[2] && match[3] === criterion) {
			found.push({ line, state: match[1], taskId: match[2] });
		}
	}
	if (found.length === 0) {
		throw new SessionPlanError(
			"criterion_not_found",
			`pending criterion not found: ${criterion}`,
		);
	}
	if (found.length > 1)
		conflict(`criterion name is ambiguous in the plan: ${criterion}`);
	const item = found[0];
	if (!item) conflict("pending criterion could not be selected");
	if (item.state.toLowerCase() !== " ") {
		conflict(`criterion is already complete: ${criterion}`);
	}
	if (item.taskId !== taskId) {
		conflict(`criterion belongs to ${item.taskId}, expected task ${taskId}`);
	}
	const nextLine = item.line.text.replace(/^(\s*- \[) \]/, "$1x]");
	if (nextLine === item.line.text) {
		conflict(`pending criterion marker is malformed: ${criterion}`);
	}
	return `${body.slice(0, item.line.start)}${nextLine}${body.slice(item.line.contentEnd)}`;
}

function validateCriterionEvidence(
	source: SessionSource,
	taskId: string,
	evidenceId: string,
): EvidenceEntry {
	let entries: EvidenceEntry[];
	try {
		entries = parseEvidenceEntries(source.evidence ?? "");
	} catch (error) {
		throw new SessionPlanError(
			"conflict",
			`session evidence ledger is malformed: ${(error as Error).message}`,
		);
	}
	const matches = entries.filter((entry) => entry.id === evidenceId);
	if (matches.length !== 1) {
		throw new SessionPlanError(
			"conflict",
			matches.length === 0
				? `evidence receipt not found: ${evidenceId}`
				: `evidence receipt id is ambiguous: ${evidenceId}`,
		);
	}
	const entry = matches[0];
	const task = source.tasks.get(taskId);
	if (!entry || !task)
		conflict(`task not found for evidence receipt: ${taskId}`);
	const attempt = entry.attempt ?? entry.task_attempt ?? 0;
	const attemptMatches =
		attempt === task.attempt &&
		(entry.task_attempt === undefined || entry.task_attempt === task.attempt);
	const isObservedRun =
		entry.provenance === "observed" &&
		entry.exit_code === 0 &&
		entry.signal === undefined &&
		typeof entry.command === "string" &&
		entry.command.trim().length > 0 &&
		!isNoopExecutionCommand(entry.command);
	const isHashedArtifact =
		entry.authorization_type === "artifact" &&
		typeof entry.artifact === "string" &&
		entry.artifact.length > 0 &&
		typeof entry.artifact_sha256 === "string" &&
		/^[a-f0-9]{64}$/.test(entry.artifact_sha256);
	if (
		entry.task_id !== taskId ||
		(entry.session_id !== undefined && entry.session_id !== source.session) ||
		!attemptMatches ||
		!evidenceResultIsSuccess(entry.result) ||
		(entry.verification_status !== undefined &&
			entry.verification_status !== "passed") ||
		(!isObservedRun && !isHashedArtifact)
	) {
		throw new SessionPlanError(
			"conflict",
			`evidence receipt is not a successful receipt for ${taskId} attempt ${task.attempt}: ${evidenceId}`,
		);
	}
	return entry;
}

function addCriterionToPlan(
	body: string,
	criterion: string,
	taskId: string,
	newline: "\n" | "\r\n",
): string {
	if (criteriaInPlan(body).some((entry) => entry.criterion === criterion)) {
		conflict(`criterion name already exists in the plan: ${criterion}`);
	}
	const entry = `- [ ] ${taskId}: ${criterion}`;
	const section = optionalCriteriaSection(body);
	if (!section) {
		const separator =
			body.length === 0 || body.endsWith(`${newline}${newline}`)
				? ""
				: body.endsWith(newline)
					? newline
					: `${newline}${newline}`;
		return `${body}${separator}${PENDING_CRITERIA_HEADING}${newline}${newline}${entry}${newline}`;
	}
	let insertBefore = section.end;
	while (
		insertBefore > section.start + 1 &&
		section.lines[insertBefore - 1]?.text.trim() === ""
	) {
		insertBefore -= 1;
	}
	const offset = section.lines[insertBefore]?.start ?? body.length;
	const prefix = body.slice(0, offset);
	const separator = prefix.length > 0 && !prefix.endsWith("\n") ? newline : "";
	return `${prefix}${separator}${entry}${newline}${body.slice(offset)}`;
}

function renderHistory(
	body: string,
	amendments: readonly SessionPlanAmendment[],
	newline: "\n" | "\r\n",
): string {
	const lines = amendments.map(
		(entry) => `${HISTORY_ENTRY}${JSON.stringify(entry)} -->`,
	);
	return `${body}${HISTORY_OPEN}${newline}${lines.join(newline)}${newline}${HISTORY_CLOSE}${newline}`;
}

function assertTaskOpen(
	tasks: ReadonlyMap<string, { state: string }>,
	taskId: string,
): void {
	const task = tasks.get(taskId);
	if (!task) {
		throw new SessionPlanError("task_not_found", `task not found: ${taskId}`);
	}
	if (isTerminalTaskState(task.state)) {
		throw new SessionPlanError(
			"task_not_open",
			`task is not open: ${taskId} (${task.state})`,
		);
	}
}

export function transferPendingPlanCriterion(
	root: string,
	input: TransferPendingCriterionInput,
): TransferPendingCriterionResult {
	return amendSessionPlan(root, { ...input, operation: "transfer" });
}

export function addPendingPlanCriterion(
	root: string,
	input: AddPendingCriterionInput,
): TransferPendingCriterionResult {
	return amendSessionPlan(root, { ...input, operation: "add" });
}

export function acceptPendingPlanCriterion(
	root: string,
	input: AcceptPendingCriterionInput,
): TransferPendingCriterionResult {
	return amendSessionPlan(root, { ...input, operation: "accept" });
}

function amendSessionPlan(
	root: string,
	input: SessionPlanAmendmentInput,
): TransferPendingCriterionResult {
	validateAmendmentInput(input);
	return withSessionLock(root, input.session, () => {
		const source = readSessionSource(root, input.session, true);
		if (source.sessionStatus === "closed") {
			throw new SessionPlanError(
				"closed",
				`Session ${input.session} is closed.`,
			);
		}
		if (source.planHistory.integrity === "diverged") {
			conflict(
				"session plan diverged from its last AFOL amendment; inspect plan history before amending",
			);
		}
		const expectedPreviousHash = input.expectedPreviousHash.toLowerCase();
		const requestedHash = requestHash(input);
		const replay = source.planHistory.amendments.find(
			(entry) => entry.request_hash === requestedHash,
		);
		if (replay) {
			if (input.operation === "accept") {
				validateCriterionEvidence(source, input.toTask, input.evidenceId);
			}
			return {
				...viewFor(input.session, source),
				status: "replayed",
				evidence_written: false,
			};
		}
		if (source.planHash !== expectedPreviousHash) {
			conflict(
				`stale session plan hash: expected ${expectedPreviousHash}, current ${source.planHash}`,
			);
		}
		assertTaskOpen(source.tasks, input.toTask);
		let body: string;
		let action: SessionPlanAmendment["action"];
		let fromTask: string | null;
		if (input.operation === "add") {
			body = addCriterionToPlan(
				source.planHistory.body,
				input.criterion,
				input.toTask,
				source.planHistory.newline,
			);
			action = "add_pending_criterion";
			fromTask = null;
		} else if (input.operation === "transfer") {
			assertTaskOpen(source.tasks, input.fromTask);
			if (
				pendingCriteria(source.planHistory.body).some(
					(entry) =>
						entry.task_id === input.toTask &&
						entry.criterion === input.criterion,
				)
			) {
				conflict(
					`destination already has this pending criterion: ${input.toTask}`,
				);
			}
			body = replaceCriterionTask(
				source.planHistory.body,
				input.criterion,
				input.fromTask,
				input.toTask,
			);
			action = "transfer_pending_criterion";
			fromTask = input.fromTask;
		} else {
			validateCriterionEvidence(source, input.toTask, input.evidenceId);
			body = acceptPendingCriterion(
				source.planHistory.body,
				input.criterion,
				input.toTask,
			);
			action = "accept_pending_criterion";
			fromTask = null;
		}
		const newline = source.planHistory.newline;
		const nextBody = body.endsWith("\n") ? body : `${body}${newline}`;
		const amendment: SessionPlanAmendment = {
			revision: source.planHistory.amendments.length + 1,
			previous_hash: source.planHash,
			previous_body_hash: planBodyFingerprint(source.planHistory.body),
			body_hash: planBodyFingerprint(nextBody),
			request_hash: requestedHash,
			action,
			criterion: input.criterion,
			from_task: fromTask,
			to_task: input.toTask,
			...(input.operation === "accept"
				? { evidence_id: input.evidenceId }
				: {}),
			recorded_at: new Date().toISOString(),
		};
		const nextPlan = renderHistory(
			nextBody,
			[...source.planHistory.amendments, amendment],
			newline,
		);
		validateAmendedPlan(nextPlan);

		const currentPlan = readBoundedSourceFile(source.planPath, "session plan", {
			maxBytes: MAX_PLAN_BYTES,
			maxLines: MAX_PLAN_LINES,
			maxCandidates: MAX_PLAN_CANDIDATES,
		});
		const currentTask = readBoundedSourceFile(source.taskPath, "session task", {
			maxBytes: MAX_PLAN_BYTES,
			maxLines: MAX_PLAN_LINES,
			maxCandidates: MAX_PLAN_CANDIDATES,
		});
		const currentEvidence = readBoundedSourceFile(
			source.evidencePath,
			"session evidence ledger",
			{
				maxBytes: MAX_EVIDENCE_BYTES,
				maxLines: MAX_EVIDENCE_LINES,
				maxCandidates: MAX_EVIDENCE_CANDIDATES,
			},
		);
		if (
			currentPlan === null ||
			sha256(currentPlan) !== source.planHash ||
			currentTask === null ||
			sha256(currentTask) !== source.taskHash ||
			(currentEvidence === null) !== (source.evidence === null) ||
			sha256(currentEvidence ?? "") !== source.evidenceHash
		) {
			conflict(
				"session plan, task, or evidence file changed while the amendment was prepared",
			);
		}
		assertSafeSourceFile(source.planPath, "session plan", false);
		atomicWriteText(source.planPath, nextPlan);
		const written = readBoundedSourceFile(source.planPath, "session plan", {
			maxBytes: MAX_PLAN_BYTES,
			maxLines: MAX_PLAN_LINES,
			maxCandidates: MAX_PLAN_CANDIDATES,
		});
		if (written !== nextPlan) {
			conflict(
				"session plan changed during amendment; inspect the current plan hash",
			);
		}
		const updated = readSessionSource(root, input.session);
		return {
			...viewFor(input.session, updated),
			status: "amended",
			evidence_written: false,
		};
	});
}

function validateAmendedPlan(plan: string): void {
	parsePlanHistory(plan);
	try {
		validateBoundedSourceText(plan, "session plan", {
			maxBytes: MAX_PLAN_BYTES,
			maxLines: MAX_PLAN_LINES,
			maxCandidates: MAX_PLAN_CANDIDATES,
		});
	} catch {
		conflict("session plan amendment exceeds the safe source limits");
	}
}
