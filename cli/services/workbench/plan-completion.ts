import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
} from "node:fs";
import { dirname } from "node:path";
import { readBoundedSourceFile } from "../io/safe-source";
import {
	divergedPlanMessage,
	type ParsedPlanSummary,
	PLAN_HISTORY_ANCHOR_FILE,
	planCriteriaForCompletion,
	planTextHash,
	readPlanHistoryAnchor,
	receiptCanAcceptCriteria,
	type SessionPlanCriterion,
	shellArgument,
} from "./session-plan";
import { type EvidenceEntry, isTerminalTaskState } from "./types";

const PLAN_LIMITS = {
	maxBytes: 1_000_000,
	maxLines: 20_000,
	maxCandidates: 20_000,
};
/** Byte cap for the best-effort scan of a plan the bounded reader refused. */
const RAW_SCAN_BYTES = 4 * 1024 * 1024;
const CRITERIA_MARKERS = [
	"## Pending Criteria",
	"<!-- afol:session-plan-history:v1",
];

/**
 * Best-effort scan of a plan that failed the bounded safety rules. Returns
 * false only when a regular file was read whole and holds no criteria marker.
 * Symlinks and non-regular files (FIFO, socket, device, directory) are never
 * opened, so a FIFO cannot block the caller while it holds the session lock;
 * they, like any failure or an oversized file, count as possibly holding criteria.
 */
function rawPlanMayHoldCriteria(planPath: string): boolean {
	let fd: number | null = null;
	try {
		const linkStat = lstatSync(planPath);
		if (!linkStat.isFile()) return true;
		fd = openSync(
			planPath,
			fsConstants.O_RDONLY |
				(fsConstants.O_NONBLOCK ?? 0) |
				(fsConstants.O_NOFOLLOW ?? 0),
		);
		const opened = fstatSync(fd);
		if (
			!opened.isFile() ||
			opened.dev !== linkStat.dev ||
			opened.ino !== linkStat.ino ||
			opened.size > RAW_SCAN_BYTES
		) {
			return true;
		}
		const buffer = Buffer.alloc(Math.min(opened.size, RAW_SCAN_BYTES) + 1);
		let length = 0;
		while (length < buffer.length) {
			const read = readSync(fd, buffer, length, buffer.length - length, null);
			if (read === 0) break;
			length += read;
		}
		if (length > RAW_SCAN_BYTES) return true;
		const text = buffer.subarray(0, length).toString("utf8");
		return CRITERIA_MARKERS.some((marker) => text.includes(marker));
	} catch {
		return true;
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

/** True when the path exists as any entry, including a dangling symlink. */
function pathPresent(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

export type PendingCriteriaDetails = {
	session: string;
	task_ids: string[];
	pending_criteria: SessionPlanCriterion[];
	evidence_ids: string[];
	next_command: string | null;
	/** Why done was refused: pending criteria, or a plan that cannot be trusted. */
	reason: "pending_criteria" | "plan_integrity";
};

/** Completion was refused because criteria are pending; any receipts are kept. */
export class PendingCriteriaError extends Error {
	readonly details: PendingCriteriaDetails;

	constructor(message: string, details: PendingCriteriaDetails) {
		super(message);
		this.name = "PendingCriteriaError";
		this.details = details;
	}
}

export type PlanCriteriaGate = {
	/** Read, integrity or parse problem with its repair action; null when usable. */
	error: string | null;
	planHash: string | null;
	summary: ParsedPlanSummary | null;
	/** Plan text when it could be read safely. */
	text: string | null;
	/**
	 * The plan's criteria cannot be known (unreadable plan that may hold them,
	 * or lost amendment history), so the problem concerns every task.
	 */
	criteriaUnknown: boolean;
};

const EMPTY_GATE: PlanCriteriaGate = {
	error: null,
	planHash: null,
	summary: null,
	text: null,
	criteriaUnknown: false,
};

/** Read criteria state; never throws for plan read or content problems. */
export function readPlanCriteriaGate(
	planPath: string,
	session: string,
): PlanCriteriaGate {
	const anchor = readPlanHistoryAnchor(dirname(planPath));
	const anchored = anchor.anchor !== null || anchor.problem !== null;
	if (!pathPresent(planPath)) {
		if (!anchored) return EMPTY_GATE;
		return {
			...EMPTY_GATE,
			error: `Session plan for ${session} is missing, but AFOL recorded amendments for it in ${PLAN_HISTORY_ANCHOR_FILE}. Restore the plan from version control or a backup.`,
			criteriaUnknown: true,
		};
	}
	let text: string | null;
	try {
		text = readBoundedSourceFile(planPath, "session plan", PLAN_LIMITS);
	} catch (error) {
		return {
			...EMPTY_GATE,
			error: `Session plan for ${session} cannot be read safely: ${(error as Error).message}. Restore it as a regular file (no symlink or hard link) within the size limits.`,
			criteriaUnknown: anchored || rawPlanMayHoldCriteria(planPath),
		};
	}
	if (
		!anchored &&
		!(
			text?.includes("## Pending Criteria") ||
			text?.includes("<!-- afol:session-plan-history:v1") ||
			(text && /^\s*- \[[ xX-]\] T-\d{2,3}: .+$/m.test(text))
		)
	) {
		return EMPTY_GATE;
	}
	const planText = text ?? "";
	let summary: ParsedPlanSummary;
	try {
		summary = planCriteriaForCompletion(planText, anchor);
	} catch (error) {
		return {
			error: `Session plan for ${session} cannot be read: ${(error as Error).message}`,
			planHash: planTextHash(planText),
			summary: null,
			text: planText,
			criteriaUnknown: false,
		};
	}
	return {
		error:
			summary.integrity === "current"
				? null
				: divergedPlanMessage(session, summary),
		planHash: planTextHash(planText),
		summary,
		text: planText,
		criteriaUnknown: summary.history_lost,
	};
}

function pendingFor(
	gate: PlanCriteriaGate,
	taskIds: readonly string[],
): SessionPlanCriterion[] {
	if (gate.error) throw new Error(gate.error);
	return (gate.summary?.pending_criteria ?? []).filter((entry) =>
		taskIds.includes(entry.task_id),
	);
}

function planConcernsTask(gate: PlanCriteriaGate, taskId: string): boolean {
	if (gate.criteriaUnknown) return true;
	if (gate.summary) {
		return (
			gate.summary.criteria.some((entry) => entry.task_id === taskId) ||
			gate.summary.history_tasks.includes(taskId)
		);
	}
	if (gate.text === null) return false;
	return (
		new RegExp(`- \\[[ xX-]\\] ${taskId}:`).test(gate.text) ||
		new RegExp(`"(?:from_task|to_task)":"${taskId}"`).test(gate.text)
	);
}

/**
 * Pending criteria that an abandon or move of one task would strand. A plan
 * problem refuses the transition when the plan has or had a criterion for this
 * task, or when its criteria cannot be known (an unreadable plan that may hold
 * criteria, or lost amendment history); otherwise it does not block the task.
 */
export function criteriaForTerminalTransition(
	planPath: string,
	session: string,
	taskId: string,
): { planHash: string | null; pending: SessionPlanCriterion[] } {
	const gate = readPlanCriteriaGate(planPath, session);
	if (gate.error) {
		if (planConcernsTask(gate, taskId)) {
			throw new Error(
				gate.criteriaUnknown
					? `${gate.error} Its criteria cannot be checked, so task ${taskId} cannot become terminal until the plan is repaired.`
					: `${gate.error} Task ${taskId} has criteria in this plan, so it cannot become terminal until the plan is repaired.`,
			);
		}
		return { planHash: gate.planHash, pending: [] };
	}
	return {
		planHash: gate.planHash,
		pending: (gate.summary?.pending_criteria ?? []).filter(
			(entry) => entry.task_id === taskId,
		),
	};
}

function quoteList(criteria: readonly SessionPlanCriterion[]): string {
	return criteria.map((entry) => JSON.stringify(entry.criterion)).join(", ");
}

function acceptCommand(
	session: string,
	criterion: SessionPlanCriterion,
	evidenceId: string,
	planHash: string,
): string {
	return `afol ss plan amend -S ${session} --accept-criterion ${shellArgument(criterion.criterion)} --to-task ${criterion.task_id} --evidence ${evidenceId} --expected-previous-hash ${planHash}`;
}

export function transferCommand(
	session: string,
	criterion: SessionPlanCriterion,
	toTask: string,
	planHash: string,
): string {
	return `afol ss plan amend -S ${session} --criterion ${shellArgument(criterion.criterion)} --from-task ${criterion.task_id} --to-task ${toTask} --expected-previous-hash ${planHash}`;
}

function observedCheckCommand(session: string, taskId: string): string {
	return `afol d ${taskId} -S ${session} -x "<check>"`;
}

/** The command that produces an observed receipt from a task's current state. */
function receiptActionFor(
	session: string,
	taskId: string,
	state: string,
): { command: string; text: string } {
	const check = observedCheckCommand(session, taskId);
	if (state === "pending") {
		return {
			command: `afol st ${taskId} -S ${session}`,
			text: `start it with afol st ${taskId} -S ${session}, then record an observed check with ${check}; it reports the exact acceptance command`,
		};
	}
	if (state === "problem") {
		return {
			command: `afol tr ${taskId} --state in_progress -S ${session}`,
			text: `resume it with afol tr ${taskId} --state in_progress -S ${session}, then record an observed check with ${check}; it reports the exact acceptance command`,
		};
	}
	return {
		command: check,
		text: `record an observed check with ${check}; it reports the exact acceptance command`,
	};
}

const FOLLOW_UP =
	"Each amendment returns the plan_hash for the next one; use it for any remaining criterion.";

/**
 * Refuse a done transition while the task holds pending criteria. The message
 * names the recorded receipt and the exact acceptance command.
 */
export function assertCriteriaAllowCompletion(
	planPath: string,
	session: string,
	receipts: readonly { taskId: string; evidence: EvidenceEntry | null }[],
): void {
	const refusal = criteriaCompletionRefusal(planPath, session, receipts);
	if (refusal) throw refusal;
}

/** The refusal for a done transition blocked by pending criteria, if any. */
export function criteriaCompletionRefusal(
	planPath: string,
	session: string,
	receipts: readonly { taskId: string; evidence: EvidenceEntry | null }[],
): PendingCriteriaError | null {
	const gate = readPlanCriteriaGate(planPath, session);
	// A plan whose criteria cannot be known blocks every completion in the
	// session; a readable but broken plan only blocks the tasks it names.
	if (
		gate.error &&
		receipts.some((receipt) => planConcernsTask(gate, receipt.taskId))
	) {
		const recorded = receipts.flatMap((receipt) =>
			receipt.evidence ? [receipt.evidence.id] : [],
		);
		return new PendingCriteriaError(
			[
				gate.error,
				recorded.length > 0
					? `Receipt ${recorded.join(", ")} stays recorded; no task was marked done.`
					: "No task was marked done.",
				`After repairing the plan, complete with afol d ${receipts[0]?.taskId ?? "<task>"} -S ${session}.`,
			].join(" "),
			{
				session,
				task_ids: receipts.map((receipt) => receipt.taskId),
				pending_criteria: [],
				evidence_ids: recorded,
				next_command: null,
				reason: "plan_integrity",
			},
		);
	}
	// A plan problem that names none of these tasks does not hold them back.
	if (gate.error) return null;
	const pending = pendingFor(
		gate,
		receipts.map((receipt) => receipt.taskId),
	);
	if (pending.length === 0) return null;
	const lines: string[] = [];
	let nextCommand: string | null = null;
	const evidenceIds: string[] = [];
	for (const receipt of receipts) {
		const own = pending.filter((entry) => entry.task_id === receipt.taskId);
		const first = own[0];
		if (!first) continue;
		const evidence = receipt.evidence;
		lines.push(
			`Task ${receipt.taskId} has a pending criterion: ${quoteList(own)}; the task stays open.`,
		);
		if (evidence && receiptCanAcceptCriteria(evidence)) {
			evidenceIds.push(evidence.id);
			const command = acceptCommand(
				session,
				first,
				evidence.id,
				gate.planHash ?? "<plan_hash>",
			);
			nextCommand ??= command;
			lines.push(
				`Receipt ${evidence.id} was recorded for attempt ${evidence.attempt ?? 0}. The owner accepts it from an interactive terminal with: ${command}`,
			);
			if (own.length > 1) lines.push(FOLLOW_UP);
			lines.push(
				`Then complete the task with: afol d ${receipt.taskId} -S ${session}`,
			);
		} else {
			const command = observedCheckCommand(session, receipt.taskId);
			nextCommand ??= command;
			lines.push(
				`${evidence ? `Receipt ${evidence.id} cannot accept a criterion. ` : ""}Record an observed check with ${command}; it reports the receipt and the acceptance command.`,
			);
		}
	}
	if (receipts.length > 1) {
		lines.push(
			`No task in this batch was marked done; after acceptance complete each with afol d <task> -S ${session}.`,
		);
	}
	return new PendingCriteriaError(lines.join(" "), {
		session,
		task_ids: [...new Set(pending.map((entry) => entry.task_id))],
		pending_criteria: pending,
		evidence_ids: evidenceIds,
		next_command: nextCommand,
		reason: "pending_criteria",
	});
}

function actionForHolder(
	session: string,
	criterion: SessionPlanCriterion,
	state: string,
	rows: readonly { taskId: string; state: string }[],
	planHash: string,
): string {
	if (!isTerminalTaskState(state)) {
		return receiptActionFor(session, criterion.task_id, state).text;
	}
	const destination = rows.find(
		(row) =>
			row.taskId !== criterion.task_id && !isTerminalTaskState(row.state),
	);
	return destination
		? `transfer it to an open task and accept it there: ${transferCommand(session, criterion, destination.taskId, planHash)}`
		: `no open task can receive it; add a pending task row to the State Board, then transfer it there with ${transferCommand(session, criterion, "<new task>", planHash)}`;
}

/** Refuse close while any task, including abandoned or moved ones, holds pending criteria. */
export function assertCriteriaAllowClose(
	planPath: string,
	session: string,
	rows: readonly { taskId: string; state: string }[],
	carryOpen: boolean,
): void {
	const gate = readPlanCriteriaGate(planPath, session);
	if (gate.error) {
		throw new Error(
			`Cannot close session ${session} until its plan is repaired: ${gate.error}`,
		);
	}
	const pending = pendingFor(
		gate,
		rows.map((row) => row.taskId),
	);
	if (pending.length === 0) return;
	const planHash = gate.planHash ?? "<plan_hash>";
	const items = pending.map((criterion) => {
		const state =
			rows.find((row) => row.taskId === criterion.task_id)?.state ?? "unknown";
		return `${criterion.task_id} ${JSON.stringify(criterion.criterion)} (${state}): ${actionForHolder(session, criterion, state, rows, planHash)}`;
	});
	const first = pending[0] as SessionPlanCriterion;
	const firstState =
		rows.find((row) => row.taskId === first.task_id)?.state ?? "unknown";
	throw new PendingCriteriaError(
		[
			carryOpen
				? `close --carry-open cannot carry pending criteria into a continuation session; resolve them in ${session} first.`
				: `Cannot close session ${session}: a task has a pending criterion.`,
			...items.map((item) => `- ${item}`),
			...(pending.length > 1 ? [FOLLOW_UP] : []),
		].join("\n"),
		{
			session,
			task_ids: [...new Set(pending.map((entry) => entry.task_id))],
			pending_criteria: pending,
			evidence_ids: [],
			next_command: isTerminalTaskState(firstState)
				? null
				: receiptActionFor(session, first.task_id, firstState).command,
			reason: "pending_criteria",
		},
	);
}

/** Verify issue for a terminal task that still holds pending criteria. */
export function planCriteriaVerifyIssue(
	gate: PlanCriteriaGate,
	session: string,
	taskId: string,
	state: string,
): string | null {
	if (gate.error) return planConcernsTask(gate, taskId) ? gate.error : null;
	const own = (gate.summary?.pending_criteria ?? []).filter(
		(entry) => entry.task_id === taskId,
	);
	if (own.length === 0) return null;
	const first = own[0] as SessionPlanCriterion;
	return `Task ${taskId} is ${state} but holds a pending criterion: ${quoteList(own)}. Transfer it to an open task with ${transferCommand(session, first, "<open task>", gate.planHash ?? "<plan_hash>")} and accept it there.`;
}
