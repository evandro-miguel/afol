import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { proofDigest } from "../artifacts/proof-bytes";
import { atomicWriteText } from "../io/atomic";
import {
	assertSafeSourceFile,
	readBoundedSourceFile,
	validateBoundedSourceText,
} from "../io/safe-source";
import { withSessionLock } from "../io/session-lock";
import { parseCanonicalStateBoardTasks } from "../local-state/workbench-index";
import { resolveProjectPath } from "../project/root";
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
const PLAN_LIMITS = {
	maxBytes: MAX_PLAN_BYTES,
	maxLines: MAX_PLAN_LINES,
	maxCandidates: MAX_PLAN_CANDIDATES,
};
const EVIDENCE_LIMITS = {
	maxBytes: MAX_EVIDENCE_BYTES,
	maxLines: MAX_EVIDENCE_LINES,
	maxCandidates: MAX_EVIDENCE_CANDIDATES,
};
const TASK_ID_RE = /^T-\d{2,3}$/;
const HASH_RE = /^[a-f0-9]{64}$/i;
const CRITERION_RE = /^\s*- \[([ xX-])\] (T-\d{2,3}): (.+)$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`+|~+)[\t ]*$/;
const HISTORY_OPEN = "<!-- afol:session-plan-history:v1 -->";
const HISTORY_ENTRY = "<!-- afol:session-plan-amendment:v1 ";
const HISTORY_CLOSE = "<!-- /afol:session-plan-history:v1 -->";
const PENDING_CRITERIA_HEADING = "## Pending Criteria";
/** Session-local record of the latest AFOL amendment, kept outside the plan. */
export const PLAN_HISTORY_ANCHOR_FILE = ".plan-history-anchor.json";
const ANCHOR_LIMITS = { maxBytes: 4_096, maxLines: 4, maxCandidates: 4 };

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
	status: "pending" | "complete" | "dropped";
};

type CriterionKey = [string, string, SessionPlanCriterion["status"]];
type LegacySettledKey = [string, string, "complete" | "dropped"];

export type SessionPlanAmendment = {
	revision: number;
	previous_hash: string;
	previous_body_hash: string;
	body_hash: string;
	/** Digest of the criteria entries before this amendment (absent in v1 rows). */
	previous_criteria_hash?: string;
	/** Digest of the criteria entries after this amendment (absent in v1 rows). */
	criteria_hash?: string;
	/** First amendment only: digest of criteria already settled in the legacy plan. */
	legacy_settled_hash?: string;
	legacy_settled_keys?: LegacySettledKey[];
	request_hash: string;
	action:
		| "add_pending_criterion"
		| "transfer_pending_criterion"
		| "accept_pending_criterion"
		| "drop_pending_criterion";
	criterion: string;
	from_task: string | null;
	to_task: string;
	evidence_id?: string;
	reason?: string;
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

export type ParsedPlanSummary = {
	integrity: "current" | "diverged";
	problem: string | null;
	/**
	 * True when AFOL recorded amendments for this session that the plan no
	 * longer shows, so its criteria cannot be trusted for any task.
	 */
	history_lost: boolean;
	/** Tasks named by any amendment row, as source or destination. */
	history_tasks: string[];
	revision: number;
	legacy_history: boolean;
	criteria: SessionPlanCriterion[];
	pending_criteria: SessionPlanCriterion[];
};

type PlanLine = {
	text: string;
	start: number;
	contentEnd: number;
	end: number;
	/** False inside code fences, on fence delimiters and in the history block. */
	content: boolean;
	/** Index of the fence opening line when this line belongs to a fence. */
	fenceIndex: number | null;
};

type CriterionLine = SessionPlanCriterion & { lineIndex: number };

type ParsedPlan = {
	text: string;
	newline: "\n" | "\r\n";
	lines: PlanLine[];
	history: { start: number; end: number; openIndex: number } | null;
	amendments: SessionPlanAmendment[];
	criteria: CriterionLine[];
	section: { start: number; end: number } | null;
	criteriaHash: string;
	integrity: "current" | "diverged";
	/** Specific integrity problem with its repair, when known. */
	problem: string | null;
	/** The plan lost amendments that the session history anchor records. */
	historyLost: boolean;
};

type SessionTask = { state: string; attempt: number; duplicate: boolean };

type SessionSource = {
	root: string;
	session: string;
	sessionDir: string;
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
	tasks: Map<string, SessionTask>;
	parsed: ParsedPlan;
};

type PlanChange =
	| { kind: "add"; criterion: string; toTask: string }
	| { kind: "transfer"; criterion: string; fromTask: string; toTask: string }
	| { kind: "accept"; criterion: string; toTask: string; evidenceId: string }
	| { kind: "drop"; criterion: string; toTask: string; reason: string };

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

function criterionKey(entry: SessionPlanCriterion): CriterionKey {
	return [entry.task_id, entry.criterion, entry.status];
}

function criteriaKeyDigest(keys: readonly CriterionKey[]): string {
	return sha256(
		JSON.stringify(
			[...keys].sort((left, right) =>
				left.join("\u0000") < right.join("\u0000") ? -1 : 1,
			),
		),
	);
}

/** Digest of the criteria entries only; other plan text never affects it. */
function criteriaDigest(criteria: readonly SessionPlanCriterion[]): string {
	return criteriaKeyDigest(criteria.map(criterionKey));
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

/** Quote one shell argument for a copyable command line. */
export function shellArgument(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Split plan text into lines and mark fenced Markdown as non-content. */
function scanPlanLines(text: string): {
	lines: PlanLine[];
	unclosedFenceIndex: number | null;
} {
	const lines: PlanLine[] = [];
	const segments = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	let start = 0;
	let fence: { marker: string; length: number; index: number } | null = null;
	for (const segment of segments) {
		const lineText = segment.replace(/\r?\n$/, "");
		let content = true;
		const fenceIndex = fence ? fence.index : null;
		let openedIndex: number | null = null;
		if (fence) {
			const closing = lineText.match(FENCE_CLOSE_RE)?.[1];
			if (
				closing &&
				closing[0] === fence.marker &&
				closing.length >= fence.length
			) {
				fence = null;
			}
			content = false;
		} else {
			const opening = lineText.match(FENCE_OPEN_RE);
			if (
				opening?.[1] &&
				!(opening[1][0] === "`" && opening[2]?.includes("`"))
			) {
				fence = {
					marker: opening[1][0] ?? "",
					length: opening[1].length,
					index: lines.length,
				};
				openedIndex = lines.length;
				content = false;
			}
		}
		lines.push({
			text: lineText,
			start,
			contentEnd: start + lineText.length,
			end: start + segment.length,
			content,
			fenceIndex: fenceIndex ?? openedIndex,
		});
		start += segment.length;
	}
	return { lines, unclosedFenceIndex: fence ? fence.index : null };
}

function parsePlan(text: string): ParsedPlan {
	const newline: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
	const { lines, unclosedFenceIndex } = scanPlanLines(text);
	const openIndexes = lines.flatMap((line, index) =>
		line.content && line.text.trim() === HISTORY_OPEN ? [index] : [],
	);
	if (openIndexes.length > 1) {
		conflict(
			`session plan has ${openIndexes.length} amendment history blocks (lines ${openIndexes
				.map((index) => index + 1)
				.join(
					", ",
				)}); keep only the AFOL-written block and remove the other copies.`,
		);
	}
	// A history marker anywhere (even fenced) means criteria are AFOL-managed.
	const anyHistoryMarker = lines.some(
		(line) => line.text.trim() === HISTORY_OPEN,
	);
	// A fenced marker could hide or relocate the real history, so it is refused
	// when the plan has criteria entries anywhere; without them it is documentation.
	const hasCriteriaEntries = lines.some((line) => CRITERION_RE.test(line.text));
	const fenced = lines.findIndex(
		(line) => !line.content && line.text.trim() === HISTORY_OPEN,
	);
	if (fenced >= 0 && hasCriteriaEntries) {
		const fenceLine = (lines[fenced]?.fenceIndex ?? fenced) + 1;
		conflict(
			lines[fenced]?.fenceIndex === unclosedFenceIndex
				? `session plan amendment history at line ${fenced + 1} is hidden by the unclosed code fence opened at line ${fenceLine}; close that fence.`
				: `session plan amendment history marker at line ${fenced + 1} is inside the code fence opened at line ${fenceLine}; remove the quoted marker or move the history block out of the fence.`,
		);
	}
	if (unclosedFenceIndex !== null) {
		const hidden = lines.findIndex(
			(line) =>
				line.fenceIndex === unclosedFenceIndex &&
				(line.text.trim() === PENDING_CRITERIA_HEADING ||
					CRITERION_RE.test(line.text)),
		);
		if (hidden >= 0) {
			conflict(
				`session plan criteria at line ${hidden + 1} are hidden by the unclosed code fence opened at line ${unclosedFenceIndex + 1}; close that fence.`,
			);
		}
	}
	let history: ParsedPlan["history"] = null;
	const amendments: SessionPlanAmendment[] = [];
	const openIndex = openIndexes[0];
	if (openIndex !== undefined) {
		let closeIndex = -1;
		const requestHashes = new Set<string>();
		for (let index = openIndex + 1; index < lines.length; index += 1) {
			const line = lines[index] as PlanLine;
			const trimmed = line.text.trim();
			if (trimmed === "") continue;
			if (trimmed === HISTORY_CLOSE) {
				closeIndex = index;
				break;
			}
			if (!trimmed.startsWith(HISTORY_ENTRY) || !trimmed.endsWith(" -->")) {
				conflict(
					`session plan amendment history is malformed at line ${index + 1}; restore the AFOL-written history line or move other text below the closing history marker.`,
				);
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed.slice(HISTORY_ENTRY.length, -4));
			} catch {
				conflict(
					`session plan amendment history is malformed at line ${index + 1}; restore the AFOL-written history line.`,
				);
			}
			const entry = parseHistoryEntry(parsed, index + 1);
			if (entry.revision !== amendments.length + 1) {
				conflict(
					`session plan amendment history has a revision gap at line ${index + 1}.`,
				);
			}
			if (requestHashes.has(entry.request_hash)) {
				conflict(
					`session plan amendment history repeats a request at line ${index + 1}.`,
				);
			}
			const previous = amendments.at(-1);
			if (
				previous?.criteria_hash !== undefined &&
				entry.criteria_hash === undefined
			) {
				conflict(
					`session plan amendment history has a v1 row after a v2 row at line ${index + 1}; restore the AFOL-written history line.`,
				);
			}
			if (previous) {
				const chained =
					entry.previous_criteria_hash !== undefined &&
					previous.criteria_hash !== undefined
						? entry.previous_criteria_hash === previous.criteria_hash
						: entry.previous_criteria_hash === undefined &&
								previous.criteria_hash === undefined
							? entry.previous_body_hash === previous.body_hash
							: true;
				if (!chained) {
					conflict(
						`session plan amendment history hash chain is malformed at line ${index + 1}.`,
					);
				}
			}
			requestHashes.add(entry.request_hash);
			amendments.push(entry);
		}
		if (closeIndex < 0) {
			conflict(
				`session plan amendment history opened at line ${openIndex + 1} has no closing marker; restore the line ${HISTORY_CLOSE}.`,
			);
		}
		for (let index = openIndex; index <= closeIndex; index += 1) {
			(lines[index] as PlanLine).content = false;
		}
		history = {
			start: (lines[openIndex] as PlanLine).start,
			end: (lines[closeIndex] as PlanLine).end,
			openIndex,
		};
	}

	const headingIndexes = lines.flatMap((line, index) =>
		line.content && /^#{1,2}\s/.test(line.text.trim()) ? [index] : [],
	);
	const sections = headingIndexes.filter(
		(index) => lines[index]?.text.trim() === PENDING_CRITERIA_HEADING,
	);
	if (sections.length > 1) {
		conflict(
			`session plan has duplicate ${PENDING_CRITERIA_HEADING} sections (lines ${sections
				.map((index) => index + 1)
				.join(", ")}); merge them into one section.`,
		);
	}
	let section: ParsedPlan["section"] = null;
	const criteria: CriterionLine[] = [];
	const sectionStart = sections[0];
	if (sectionStart !== undefined) {
		const boundaries = [
			...headingIndexes.filter((index) => index > sectionStart),
			...(history && history.openIndex > sectionStart
				? [history.openIndex]
				: []),
		];
		const end = boundaries.length > 0 ? Math.min(...boundaries) : lines.length;
		section = { start: sectionStart, end };
		for (let index = sectionStart + 1; index < end; index += 1) {
			const line = lines[index] as PlanLine;
			if (!line.content) continue;
			const match = line.text.match(CRITERION_RE);
			const criterion = match?.[3]?.trim();
			if (!match?.[1] || !match[2] || !criterion) continue;
			const box = match[1].toLowerCase();
			criteria.push({
				task_id: match[2],
				criterion,
				status: box === " " ? "pending" : box === "-" ? "dropped" : "complete",
				lineIndex: index,
			});
		}
	}
	const criteriaHash = criteriaDigest(criteria);
	const last = amendments.at(-1);
	// Once AFOL manages the plan, a closed criterion needs the history row that
	// closed it, or must belong to the exact legacy baseline recorded on migration.
	const unrecorded = criteria.filter(
		(entry) =>
			anyHistoryMarker &&
			entry.status !== "pending" &&
			!amendments.some(
				(amendment) =>
					amendment.criterion === entry.criterion &&
					amendment.to_task === entry.task_id &&
					amendment.action ===
						(entry.status === "complete"
							? "accept_pending_criterion"
							: "drop_pending_criterion"),
			),
	);
	const problem = unrecordedSettlementProblem(unrecorded, amendments[0]);
	const integrity =
		!problem &&
		(!last ||
			(last.criteria_hash !== undefined
				? last.criteria_hash === criteriaHash
				: planBodyFingerprint(text.slice(0, history?.start ?? text.length)) ===
					last.body_hash))
			? "current"
			: "diverged";
	return {
		text,
		newline,
		lines,
		history,
		amendments,
		criteria,
		section,
		criteriaHash,
		integrity,
		problem,
		historyLost: false,
	};
}

/** Point only to an unexpected settlement, never to a verified legacy entry. */
function unrecordedSettlementProblem(
	unrecorded: readonly CriterionLine[],
	first: SessionPlanAmendment | undefined,
): string | null {
	const legacyHash = first?.legacy_settled_hash;
	let unmatched = unrecorded[0];
	if (legacyHash) {
		if (legacyHash === criteriaDigest(unrecorded)) return null;
		const counts = new Map<string, number>();
		for (const key of first?.legacy_settled_keys ?? []) {
			const id = JSON.stringify(key);
			counts.set(id, (counts.get(id) ?? 0) + 1);
		}
		unmatched = first?.legacy_settled_keys
			? unrecorded.find((entry) => {
					const id = JSON.stringify(criterionKey(entry));
					const count = counts.get(id) ?? 0;
					if (count === 0) return true;
					counts.set(id, count - 1);
					return false;
				})
			: undefined;
		if (!unmatched) {
			return "legacy settled criteria no longer match the recorded plan history; restore the criteria from the last AFOL amendment before retrying.";
		}
	}
	return unmatched
		? `criterion ${JSON.stringify(unmatched.criterion)} for ${unmatched.task_id} is marked ${unmatched.status} without a matching AFOL ${unmatched.status === "complete" ? "acceptance" : "drop"} in the plan history; restore "- [ ]" on line ${unmatched.lineIndex + 1} and record the decision with afol ss plan amend.`
		: null;
}

/*
 * Plan history anchor. AFOL writes the latest amendment's identity to a
 * session-local file after every amendment. When that file exists, the plan
 * must still contain that amendment row; deleting the history block and
 * hand-checking criteria then reads as diverged instead of as a legacy plan.
 * This is tamper evidence for accidental or casual edits, not security:
 * deleting both the history block and the anchor still bypasses the check.
 * The plan is written before the anchor, so an anchor that lags the plan
 * after a crash is accepted (the row is still present in the history).
 */
type PlanHistoryAnchor = {
	version: 1;
	revision: number;
	request_hash: string;
	criteria_hash: string | null;
};

export type PlanHistoryAnchorRead = {
	anchor: PlanHistoryAnchor | null;
	/** Read or format problem with its repair; null when absent or valid. */
	problem: string | null;
};

export function planHistoryAnchorPath(sessionDir: string): string {
	return join(sessionDir, PLAN_HISTORY_ANCHOR_FILE);
}

/** Read the anchor; never throws. A non-regular or linked file is a problem. */
export function readPlanHistoryAnchor(
	sessionDir: string,
): PlanHistoryAnchorRead {
	let text: string | null;
	try {
		text = readBoundedSourceFile(
			planHistoryAnchorPath(sessionDir),
			"plan history anchor",
			ANCHOR_LIMITS,
		);
	} catch (error) {
		return {
			anchor: null,
			problem: `the plan history anchor ${PLAN_HISTORY_ANCHOR_FILE} cannot be read safely (${(error as Error).message}); restore it as a regular file from version control or a backup.`,
		};
	}
	if (text === null) return { anchor: null, problem: null };
	try {
		const value = JSON.parse(text) as Record<string, unknown>;
		if (
			value.version === 1 &&
			Number.isSafeInteger(value.revision) &&
			(value.revision as number) > 0 &&
			typeof value.request_hash === "string" &&
			HASH_RE.test(value.request_hash) &&
			(value.criteria_hash === null ||
				(typeof value.criteria_hash === "string" &&
					HASH_RE.test(value.criteria_hash)))
		) {
			return {
				anchor: {
					version: 1,
					revision: value.revision as number,
					request_hash: value.request_hash,
					criteria_hash: value.criteria_hash as string | null,
				},
				problem: null,
			};
		}
	} catch {
		// Reported below.
	}
	return {
		anchor: null,
		problem: `the plan history anchor ${PLAN_HISTORY_ANCHOR_FILE} is malformed; restore it from version control or a backup.`,
	};
}

function anchorProblem(
	parsed: ParsedPlan,
	read: PlanHistoryAnchorRead,
): string | null {
	if (read.problem) return read.problem;
	const anchor = read.anchor;
	if (!anchor) return null;
	const recorded = parsed.amendments.some(
		(entry) =>
			entry.revision === anchor.revision &&
			entry.request_hash === anchor.request_hash &&
			(entry.criteria_hash ?? null) === anchor.criteria_hash,
	);
	if (recorded) return null;
	return parsed.amendments.length === 0
		? `the plan has no amendment history, but AFOL recorded revision ${anchor.revision} for this session in ${PLAN_HISTORY_ANCHOR_FILE}; restore the AFOL-written history block and the criteria it records from version control or a backup.`
		: `the plan amendment history does not contain revision ${anchor.revision} that AFOL recorded in ${PLAN_HISTORY_ANCHOR_FILE}; restore the AFOL-written history block and the criteria it records from version control or a backup.`;
}

function withAnchor(
	parsed: ParsedPlan,
	read: PlanHistoryAnchorRead,
): ParsedPlan {
	const problem = anchorProblem(parsed, read);
	if (!problem) return parsed;
	return { ...parsed, integrity: "diverged", problem, historyLost: true };
}

function anchorTextFor(plan: string): string | null {
	const last = parsePlan(plan).amendments.at(-1);
	if (!last) return null;
	const anchor: PlanHistoryAnchor = {
		version: 1,
		revision: last.revision,
		request_hash: last.request_hash,
		criteria_hash: last.criteria_hash ?? null,
	};
	return `${JSON.stringify(anchor)}\n`;
}

/** Point the anchor at the plan's latest amendment, or remove it when none. */
function syncPlanHistoryAnchor(sessionDir: string, plan: string): void {
	const path = planHistoryAnchorPath(sessionDir);
	const text = anchorTextFor(plan);
	if (text === null) {
		rmSync(path, { force: true });
		return;
	}
	atomicWriteText(path, text);
}

function isLegacySettledKey(input: unknown): input is LegacySettledKey {
	return (
		Array.isArray(input) &&
		input.length === 3 &&
		typeof input[0] === "string" &&
		TASK_ID_RE.test(input[0]) &&
		typeof input[1] === "string" &&
		input[1] !== "" &&
		input[1].trim() === input[1] &&
		(input[2] === "complete" || input[2] === "dropped")
	);
}

function parseHistoryEntry(input: unknown, line: number): SessionPlanAmendment {
	const malformed = (): never =>
		conflict(
			`session plan amendment history is malformed at line ${line}; restore the AFOL-written history line.`,
		);
	if (input === null || typeof input !== "object" || Array.isArray(input)) {
		malformed();
	}
	const value = input as Record<string, unknown>;
	const validHash = (candidate: unknown): candidate is string =>
		typeof candidate === "string" && HASH_RE.test(candidate);
	const action = value.action;
	const transfer = action === "transfer_pending_criterion";
	if (
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 1 ||
		!validHash(value.previous_hash) ||
		!validHash(value.previous_body_hash) ||
		!validHash(value.body_hash) ||
		!validHash(value.request_hash) ||
		(value.criteria_hash === undefined) !==
			(value.previous_criteria_hash === undefined) ||
		(value.criteria_hash !== undefined &&
			(!validHash(value.criteria_hash) ||
				!validHash(value.previous_criteria_hash))) ||
		(value.legacy_settled_hash !== undefined &&
			(value.revision !== 1 ||
				!validHash(value.criteria_hash) ||
				!validHash(value.legacy_settled_hash))) ||
		(action !== "add_pending_criterion" &&
			action !== "transfer_pending_criterion" &&
			action !== "accept_pending_criterion" &&
			action !== "drop_pending_criterion") ||
		typeof value.criterion !== "string" ||
		value.criterion.trim() !== value.criterion ||
		!TASK_ID_RE.test(String(value.to_task)) ||
		(transfer
			? !TASK_ID_RE.test(String(value.from_task)) ||
				value.from_task === value.to_task
			: value.from_task !== null) ||
		(action === "accept_pending_criterion"
			? typeof value.evidence_id !== "string" || value.evidence_id.trim() === ""
			: value.evidence_id !== undefined) ||
		(action === "drop_pending_criterion"
			? typeof value.reason !== "string" || value.reason.trim() === ""
			: value.reason !== undefined) ||
		typeof value.recorded_at !== "string" ||
		!Number.isFinite(Date.parse(value.recorded_at))
	) {
		malformed();
	}
	const legacyKeys = value.legacy_settled_keys;
	const validatedLegacyKeys =
		Array.isArray(legacyKeys) &&
		legacyKeys.length > 0 &&
		legacyKeys.every(isLegacySettledKey)
			? legacyKeys
			: undefined;
	if (
		legacyKeys !== undefined &&
		(!validatedLegacyKeys ||
			value.legacy_settled_hash !== criteriaKeyDigest(validatedLegacyKeys))
	)
		malformed();

	return {
		revision: value.revision as number,
		previous_hash: value.previous_hash as string,
		previous_body_hash: value.previous_body_hash as string,
		body_hash: value.body_hash as string,
		...(typeof value.criteria_hash === "string"
			? {
					previous_criteria_hash: value.previous_criteria_hash as string,
					criteria_hash: value.criteria_hash,
				}
			: {}),
		...(typeof value.legacy_settled_hash === "string"
			? { legacy_settled_hash: value.legacy_settled_hash }
			: {}),
		...(validatedLegacyKeys
			? { legacy_settled_keys: validatedLegacyKeys }
			: {}),
		request_hash: value.request_hash as string,
		action: action as SessionPlanAmendment["action"],
		criterion: value.criterion as string,
		from_task: typeof value.from_task === "string" ? value.from_task : null,
		to_task: String(value.to_task),
		...(typeof value.evidence_id === "string"
			? { evidence_id: value.evidence_id }
			: {}),
		...(typeof value.reason === "string" ? { reason: value.reason } : {}),
		recorded_at: value.recorded_at as string,
	};
}

function publicCriteria(
	criteria: readonly CriterionLine[],
): SessionPlanCriterion[] {
	return criteria.map(({ task_id, criterion, status }) => ({
		task_id,
		criterion,
		status,
	}));
}

function pendingOf(parsed: ParsedPlan): SessionPlanCriterion[] {
	return publicCriteria(
		parsed.criteria.filter((entry) => entry.status === "pending"),
	);
}

/** Explain a diverged plan and the edit that restores it. */
export function divergedPlanMessage(
	session: string,
	plan: ParsedPlanSummary,
): string {
	if (plan.problem) {
		return `session plan diverged: ${plan.problem} Inspect the recorded amendments with afol ss plan show -S ${session}.`;
	}
	return plan.legacy_history
		? `session plan diverged from its last AFOL amendment (revision ${plan.revision}, recorded before criteria digests); restore the plan text above the history block to its revision ${plan.revision} state, then retry. Inspect it with afol ss plan show -S ${session}.`
		: `session plan diverged: the ${PENDING_CRITERIA_HEADING} entries changed outside AFOL after revision ${plan.revision}. Undo that manual criteria edit (other plan sections may change freely), then retry. Inspect the recorded amendments with afol ss plan show -S ${session}.`;
}

/** Parse criteria and history from canonical plan text without I/O. */
export function planCriteriaForCompletion(
	planText: string,
	anchor: PlanHistoryAnchorRead = { anchor: null, problem: null },
): ParsedPlanSummary {
	const parsed = withAnchor(parsePlan(planText), anchor);
	const last = parsed.amendments.at(-1);
	return {
		integrity: parsed.integrity,
		problem: parsed.problem,
		history_lost: parsed.historyLost,
		history_tasks: [
			...new Set(
				parsed.amendments.flatMap((entry) =>
					entry.from_task ? [entry.from_task, entry.to_task] : [entry.to_task],
				),
			),
		],
		revision: parsed.amendments.length,
		legacy_history: last !== undefined && last.criteria_hash === undefined,
		criteria: publicCriteria(parsed.criteria),
		pending_criteria: pendingOf(parsed),
	};
}

export function planTextHash(planText: string): string {
	return sha256(planText);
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
	const task = readBoundedSourceFile(
		paths.taskPath,
		"session task",
		PLAN_LIMITS,
	);
	if (task === null) {
		throw new SessionPlanError(
			"not_found",
			`session task not found: ${session}`,
		);
	}
	const taskState = parseTaskLifecycleState(task, paths.taskPath, session);
	// Malformed rows only affect the task they would describe; valid rows stay usable.
	const parsedBoard = parseCanonicalStateBoardTasks(
		session,
		paths.taskPath,
		task,
	);
	const tasks = new Map<string, SessionTask>();
	for (const row of parsedBoard.tasks) {
		const attemptMatch = row.notes.match(/(?:^|\s)attempt=(\d+)(?=\s|$)/);
		const existing = tasks.get(row.task_id);
		tasks.set(row.task_id, {
			state: row.state,
			attempt: Number.parseInt(attemptMatch?.[1] ?? "0", 10),
			duplicate: existing !== undefined,
		});
	}

	const plan = readBoundedSourceFile(
		paths.planPath,
		"session plan",
		PLAN_LIMITS,
	);
	if (plan === null) {
		throw new SessionPlanError(
			"not_found",
			`session plan not found: ${session}`,
		);
	}
	const evidence = includeEvidence
		? readBoundedSourceFile(
				paths.evidencePath,
				"session evidence ledger",
				EVIDENCE_LIMITS,
			)
		: null;
	return {
		root,
		session,
		sessionDir: paths.sessionDir,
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
		parsed: withAnchor(
			parsePlan(plan),
			readPlanHistoryAnchor(paths.sessionDir),
		),
	};
}

function viewFor(session: string, source: SessionSource): SessionPlanView {
	return {
		session,
		session_status: source.sessionStatus,
		plan_hash: source.planHash,
		revision: source.parsed.amendments.length,
		integrity: source.parsed.integrity,
		pending_criteria: pendingOf(source.parsed),
		amendments: source.parsed.amendments,
	};
}

export function readSessionPlan(
	root: string,
	session: string,
): SessionPlanView {
	const source = readSessionSource(root, session);
	const currentPlan = readBoundedSourceFile(
		source.planPath,
		"session plan",
		PLAN_LIMITS,
	);
	const currentTask = readBoundedSourceFile(
		source.taskPath,
		"session task",
		PLAN_LIMITS,
	);
	if (
		currentPlan === null ||
		sha256(currentPlan) !== source.planHash ||
		currentTask === null ||
		sha256(currentTask) !== source.taskHash
	) {
		conflict(
			"session plan or task file changed while the snapshot was read; retry the command.",
		);
	}
	return viewFor(session, source);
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
		hasControlCharacters(input.criterion) ||
		input.criterion.includes("<!--") ||
		input.criterion.includes("-->")
	) {
		throw new SessionPlanError(
			"invalid",
			"--criterion must be 1-200 printable characters with no outer whitespace and no HTML comment markers.",
		);
	}
	if (input.operation === "add" && input.criterion.startsWith("-")) {
		throw new SessionPlanError(
			"invalid",
			"--add-criterion cannot start with '-': command flags could not name it later for transfer or acceptance. Reword it, for example without the leading dash.",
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

function requestHashFor(
	change: PlanChange,
	expectedPreviousHash: string,
): string {
	const action =
		change.kind === "add"
			? "add_pending_criterion"
			: change.kind === "transfer"
				? "transfer_pending_criterion"
				: change.kind === "accept"
					? "accept_pending_criterion"
					: "drop_pending_criterion";
	return sha256(
		JSON.stringify({
			action,
			expected_previous_hash: expectedPreviousHash.toLowerCase(),
			criterion: change.criterion,
			from_task: change.kind === "transfer" ? change.fromTask : null,
			to_task: change.toTask,
			...(change.kind === "accept" ? { evidence_id: change.evidenceId } : {}),
			...(change.kind === "drop" ? { reason: change.reason } : {}),
		}),
	);
}

/** A receipt that may accept a pending criterion: observed success or hashed artifact. */
export function receiptCanAcceptCriteria(entry: EvidenceEntry): boolean {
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
	return (
		(isObservedRun || isHashedArtifact) &&
		evidenceResultIsSuccess(entry.result) &&
		(entry.verification_status === undefined ||
			entry.verification_status === "passed")
	);
}

function findReceipt(source: SessionSource, evidenceId: string): EvidenceEntry {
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
	if (matches.length !== 1 || !matches[0]) {
		throw new SessionPlanError(
			"conflict",
			matches.length === 0
				? `evidence receipt not found: ${evidenceId}. Record one with afol d <task> -S ${source.session} -x "<check>"; it reports the receipt id.`
				: `evidence receipt id is ambiguous: ${evidenceId}`,
		);
	}
	return matches[0];
}

function validateCriterionEvidence(
	source: SessionSource,
	taskId: string,
	evidenceId: string,
): EvidenceEntry {
	const entry = findReceipt(source, evidenceId);
	const task = taskFor(source.tasks, taskId);
	const attempt = entry.attempt ?? entry.task_attempt ?? 0;
	const attemptMatches =
		attempt === task.attempt &&
		(entry.task_attempt === undefined || entry.task_attempt === task.attempt);
	if (
		entry.task_id !== taskId ||
		(entry.session_id !== undefined && entry.session_id !== source.session) ||
		!attemptMatches ||
		!receiptCanAcceptCriteria(entry)
	) {
		throw new SessionPlanError(
			"conflict",
			`evidence receipt is not a successful receipt for ${taskId} attempt ${task.attempt}: ${evidenceId}. Record one with afol d ${taskId} -S ${source.session} -x "<check>".`,
		);
	}
	if (
		entry.authorization_type === "artifact" &&
		typeof entry.artifact === "string" &&
		typeof entry.artifact_sha256 === "string"
	) {
		const resolved = resolveProjectPath(source.root, entry.artifact);
		let current: string | null = null;
		if (resolved.ok && existsSync(resolved.value.path)) {
			try {
				current = proofDigest(resolved.value.path);
			} catch {
				current = null;
			}
		}
		if (current !== entry.artifact_sha256) {
			throw new SessionPlanError(
				"conflict",
				`${current === null ? "artifact for receipt is missing" : "artifact changed after receipt"} ${evidenceId}: ${entry.artifact}. Record a new receipt for ${taskId} with the current artifact.`,
			);
		}
	}
	return entry;
}

function taskFor(
	tasks: ReadonlyMap<string, SessionTask>,
	taskId: string,
): SessionTask {
	const task = tasks.get(taskId);
	if (!task) {
		throw new SessionPlanError(
			"task_not_found",
			`task not found: ${taskId}. List session tasks with afol ss ready -S <session>.`,
		);
	}
	if (task.duplicate) {
		conflict(`duplicate task id in session State Board: ${taskId}`);
	}
	return task;
}

function assertTaskOpen(
	tasks: ReadonlyMap<string, SessionTask>,
	taskId: string,
): void {
	const task = taskFor(tasks, taskId);
	if (isTerminalTaskState(task.state)) {
		throw new SessionPlanError(
			"task_not_open",
			`task is not open: ${taskId} (${task.state}). Choose an open destination task; list them with afol ss ready -S <session>.`,
		);
	}
}

function selectCriterion(parsed: ParsedPlan, criterion: string): CriterionLine {
	const found = parsed.criteria.filter(
		(entry) => entry.criterion === criterion,
	);
	if (found.length === 0) {
		throw new SessionPlanError(
			"criterion_not_found",
			`pending criterion not found: ${criterion}. List criteria with afol ss plan show -S <session>.`,
		);
	}
	if (found.length > 1) {
		conflict(`criterion name is ambiguous in the plan: ${criterion}`);
	}
	return found[0] as CriterionLine;
}

function editForChange(
	parsed: ParsedPlan,
	change: PlanChange,
): { offset: number; remove: number; insert: string } {
	const newline = parsed.newline;
	if (change.kind === "add") {
		if (parsed.criteria.some((entry) => entry.criterion === change.criterion)) {
			conflict(
				`criterion name already exists in the plan: ${change.criterion}`,
			);
		}
		const entry = `- [ ] ${change.toTask}: ${change.criterion}`;
		if (!parsed.section) {
			const offset = parsed.history?.start ?? parsed.text.length;
			const before = parsed.text.slice(0, offset);
			const separator =
				before.length === 0 || before.endsWith(`${newline}${newline}`)
					? ""
					: before.endsWith("\n")
						? newline
						: `${newline}${newline}`;
			return {
				offset,
				remove: 0,
				insert: `${separator}${PENDING_CRITERIA_HEADING}${newline}${newline}${entry}${newline}${parsed.history ? newline : ""}`,
			};
		}
		let insertBefore = parsed.section.end;
		while (
			insertBefore > parsed.section.start + 1 &&
			parsed.lines[insertBefore - 1]?.text.trim() === ""
		) {
			insertBefore -= 1;
		}
		const offset = parsed.lines[insertBefore]?.start ?? parsed.text.length;
		const before = parsed.text.slice(0, offset);
		const separator =
			before.length > 0 && !before.endsWith("\n") ? newline : "";
		return { offset, remove: 0, insert: `${separator}${entry}${newline}` };
	}
	const item = selectCriterion(parsed, change.criterion);
	if (item.status !== "pending") {
		conflict(
			`criterion is already ${item.status}: ${change.criterion}. Only pending criteria can be ${change.kind === "transfer" ? "transferred" : change.kind === "accept" ? "accepted" : "dropped"}.`,
		);
	}
	const owner = change.kind === "transfer" ? change.fromTask : change.toTask;
	if (item.task_id !== owner) {
		conflict(
			`criterion belongs to ${item.task_id}, expected ${change.kind === "transfer" ? "source task" : "task"} ${owner}`,
		);
	}
	const line = parsed.lines[item.lineIndex] as PlanLine;
	const next =
		change.kind === "transfer"
			? line.text.replace(
					new RegExp(`^(\\s*- \\[ \\] )${change.fromTask}(: )`),
					`$1${change.toTask}$2`,
				)
			: line.text.replace(
					/^(\s*- \[) \]/,
					change.kind === "accept" ? "$1x]" : "$1-]",
				);
	if (next === line.text) {
		conflict(`pending criterion marker is malformed: ${change.criterion}`);
	}
	return {
		offset: line.start,
		remove: line.contentEnd - line.start,
		insert: next,
	};
}

function renderHistory(
	amendments: readonly SessionPlanAmendment[],
	newline: "\n" | "\r\n",
): string {
	const rows = amendments.map(
		(entry) => `${HISTORY_ENTRY}${JSON.stringify(entry)} -->`,
	);
	return `${HISTORY_OPEN}${newline}${rows.join(newline)}${newline}${HISTORY_CLOSE}${newline}`;
}

/** Apply one change to plan text and record it in the history block; pure. */
function applyChange(
	plan: string,
	change: PlanChange,
	requestHash: string,
): string {
	const parsed = parsePlan(plan);
	const edit = editForChange(parsed, change);
	let edited = `${plan.slice(0, edit.offset)}${edit.insert}${plan.slice(edit.offset + edit.remove)}`;
	const delta = edit.insert.length - edit.remove;
	let historyRange: { start: number; end: number } | null = null;
	if (parsed.history) {
		const shift = edit.offset <= parsed.history.start ? delta : 0;
		historyRange = {
			start: parsed.history.start + shift,
			end: parsed.history.end + shift,
		};
	} else if (!edited.endsWith("\n")) {
		edited = `${edited}${parsed.newline}`;
	}
	const editedParsed = parsePlan(edited);
	const legacySettled = parsed.history
		? []
		: parsed.criteria.flatMap<LegacySettledKey>(
				({ task_id, criterion, status }) =>
					status === "pending" ? [] : [[task_id, criterion, status]],
			);
	const amendment: SessionPlanAmendment = {
		revision: parsed.amendments.length + 1,
		previous_hash: sha256(plan),
		previous_body_hash: planBodyFingerprint(
			plan.slice(0, parsed.history?.start ?? plan.length),
		),
		body_hash: planBodyFingerprint(
			edited.slice(0, historyRange?.start ?? edited.length),
		),
		previous_criteria_hash: parsed.criteriaHash,
		criteria_hash: editedParsed.criteriaHash,
		...(legacySettled.length > 0
			? {
					legacy_settled_hash: criteriaKeyDigest(legacySettled),
					legacy_settled_keys: legacySettled,
				}
			: {}),
		request_hash: requestHash,
		action:
			change.kind === "add"
				? "add_pending_criterion"
				: change.kind === "transfer"
					? "transfer_pending_criterion"
					: change.kind === "accept"
						? "accept_pending_criterion"
						: "drop_pending_criterion",
		criterion: change.criterion,
		from_task: change.kind === "transfer" ? change.fromTask : null,
		to_task: change.toTask,
		...(change.kind === "accept" ? { evidence_id: change.evidenceId } : {}),
		...(change.kind === "drop" ? { reason: change.reason } : {}),
		recorded_at: new Date().toISOString(),
	};
	const block = renderHistory(
		[...parsed.amendments, amendment],
		parsed.newline,
	);
	const next = historyRange
		? `${edited.slice(0, historyRange.start)}${block}${edited.slice(historyRange.end)}`
		: `${edited}${block}`;
	validateAmendedPlan(next, amendment.revision);
	return next;
}

function validateAmendedPlan(plan: string, revision: number): void {
	const parsed = parsePlan(plan);
	if (parsed.amendments.length !== revision || parsed.integrity !== "current") {
		conflict(
			"session plan amendment could not be verified after rendering; the plan is unchanged.",
		);
	}
	try {
		validateBoundedSourceText(plan, "session plan", PLAN_LIMITS);
	} catch {
		conflict("session plan amendment exceeds the safe source limits");
	}
}

function writeVerifiedPlan(source: SessionSource, nextPlan: string): void {
	const currentPlan = readBoundedSourceFile(
		source.planPath,
		"session plan",
		PLAN_LIMITS,
	);
	const currentTask = readBoundedSourceFile(
		source.taskPath,
		"session task",
		PLAN_LIMITS,
	);
	const currentEvidence =
		source.evidenceHash === null
			? null
			: readBoundedSourceFile(
					source.evidencePath,
					"session evidence ledger",
					EVIDENCE_LIMITS,
				);
	if (
		currentPlan === null ||
		sha256(currentPlan) !== source.planHash ||
		currentTask === null ||
		sha256(currentTask) !== source.taskHash ||
		(source.evidenceHash !== null &&
			((currentEvidence === null) !== (source.evidence === null) ||
				sha256(currentEvidence ?? "") !== source.evidenceHash))
	) {
		conflict(
			"session plan, task, or evidence file changed while the amendment was prepared; read the plan again and retry.",
		);
	}
	assertSafeSourceFile(source.planPath, "session plan", false);
	atomicWriteText(source.planPath, nextPlan);
	const written = readBoundedSourceFile(
		source.planPath,
		"session plan",
		PLAN_LIMITS,
	);
	if (written !== nextPlan) {
		conflict(
			"session plan changed during amendment; inspect the current plan hash",
		);
	}
}

function assertPlanCurrent(source: SessionSource): void {
	if (source.parsed.integrity === "diverged") {
		conflict(
			divergedPlanMessage(
				source.session,
				planCriteriaForCompletion(
					source.plan,
					readPlanHistoryAnchor(source.sessionDir),
				),
			),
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

function changeFor(input: SessionPlanAmendmentInput): PlanChange {
	if (input.operation === "add") {
		return { kind: "add", criterion: input.criterion, toTask: input.toTask };
	}
	if (input.operation === "transfer") {
		return {
			kind: "transfer",
			criterion: input.criterion,
			fromTask: input.fromTask,
			toTask: input.toTask,
		};
	}
	return {
		kind: "accept",
		criterion: input.criterion,
		toTask: input.toTask,
		evidenceId: input.evidenceId,
	};
}

function amendSessionPlan(
	root: string,
	input: SessionPlanAmendmentInput,
): TransferPendingCriterionResult {
	validateAmendmentInput(input);
	return withSessionLock(root, input.session, () => {
		const source = readSessionSource(root, input.session, true);
		const change = changeFor(input);
		const requestedHash = requestHashFor(change, input.expectedPreviousHash);
		// A recorded request is answered as a replay before any state check, so a
		// retry after a lost response stays idempotent after close or a new attempt.
		if (
			source.parsed.amendments.some(
				(entry) => entry.request_hash === requestedHash,
			)
		) {
			return {
				...viewFor(input.session, source),
				status: "replayed",
				evidence_written: false,
			};
		}
		if (source.sessionStatus === "closed") {
			throw new SessionPlanError(
				"closed",
				`Session ${input.session} is closed.`,
			);
		}
		assertPlanCurrent(source);
		const expectedPreviousHash = input.expectedPreviousHash.toLowerCase();
		if (source.planHash !== expectedPreviousHash) {
			conflict(
				`stale session plan hash: expected ${expectedPreviousHash}, current ${source.planHash}. Read the plan with afol ss plan show -S ${input.session} -j and retry with its plan_hash.`,
			);
		}
		assertTaskOpen(source.tasks, input.toTask);
		if (input.operation === "transfer") {
			// The source may be terminal: transfer is the recovery path for a
			// criterion stranded on a moved or abandoned task.
			taskFor(source.tasks, input.fromTask);
		}
		if (input.operation === "accept") {
			validateCriterionEvidence(source, input.toTask, input.evidenceId);
		}
		const nextPlan = applyChange(source.plan, change, requestedHash);
		writeVerifiedPlan(source, nextPlan);
		syncPlanHistoryAnchor(source.sessionDir, nextPlan);
		const updated = readSessionSource(root, input.session);
		return {
			...viewFor(input.session, updated),
			status: "amended",
			evidence_written: false,
		};
	});
}

/**
 * Mark every pending criterion of a task as dropped and record each drop in the
 * amendment history. Returns the original plan bytes so the caller can restore
 * them if its own transition fails, or null when nothing was pending.
 */
export function dropPendingCriteriaForTask(
	root: string,
	input: { session: string; taskId: string; reason: string },
): {
	originalPlan: string;
	planPath: string;
	sessionDir: string;
	dropped: string[];
} | null {
	return withSessionLock(root, input.session, () => {
		const source = readSessionSource(root, input.session);
		const pending = pendingOf(source.parsed).filter(
			(entry) => entry.task_id === input.taskId,
		);
		if (pending.length === 0) return null;
		assertPlanCurrent(source);
		let plan = source.plan;
		for (const entry of pending) {
			const change: PlanChange = {
				kind: "drop",
				criterion: entry.criterion,
				toTask: input.taskId,
				reason: input.reason,
			};
			plan = applyChange(plan, change, requestHashFor(change, sha256(plan)));
		}
		writeVerifiedPlan(source, plan);
		syncPlanHistoryAnchor(source.sessionDir, plan);
		return {
			originalPlan: source.plan,
			planPath: source.planPath,
			sessionDir: source.sessionDir,
			dropped: pending.map((entry) => entry.criterion),
		};
	});
}

/**
 * Undo a drop after the caller's transition failed. The anchor goes back first,
 * so a crash in between leaves an anchor that the plan history still contains.
 */
export function restorePlanAfterDrop(dropped: {
	originalPlan: string;
	planPath: string;
	sessionDir: string;
}): void {
	syncPlanHistoryAnchor(dropped.sessionDir, dropped.originalPlan);
	atomicWriteText(dropped.planPath, dropped.originalPlan);
}
