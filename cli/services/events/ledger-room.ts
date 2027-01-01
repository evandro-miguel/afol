import { withSessionLock } from "../io/session-lock";
import { resolveProjectPaths } from "../project/paths";
import { EVENT_LEDGER_LIMITS, measureEventLedgerUsage } from "./ledger";
import {
	EVENT_LEDGER_ROTATION_DESIGN_PATH,
	EVENT_LEDGER_ROTATION_ISSUE_URL,
} from "./ledger-usage";

export const EVENT_LEDGER_INSUFFICIENT_ROOM_CODE =
	"EVENT_LEDGER_INSUFFICIENT_ROOM";

export type EventLedgerRoomKind = "new" | "finish";

export const EVENT_LEDGER_ROOM_RESERVES = Object.freeze({
	new: Object.freeze({ bytes: 256 * 1024, lines: 1_000 }),
	finish: Object.freeze({ bytes: 16 * 1024, lines: 64 }),
});

// Round-9 measurement found the largest normal single-task observed-done
// payload at 1,118 bytes and 4 lines. Batch completion repeats that shape per
// task, so finishing room must cover at least twice that measured payload.
export const EVENT_LEDGER_FINISH_TASK_PAYLOAD = Object.freeze({
	bytes: 1_118,
	lines: 4,
});

export function eventLedgerRoomRequirement(
	kind: EventLedgerRoomKind,
	taskCount = 1,
): { bytes: number; lines: number } {
	const reserve = EVENT_LEDGER_ROOM_RESERVES[kind];
	if (kind === "new") return reserve;
	const tasks = Math.max(1, Math.floor(taskCount));
	return {
		bytes: Math.max(
			reserve.bytes,
			tasks * 2 * EVENT_LEDGER_FINISH_TASK_PAYLOAD.bytes,
		),
		lines: Math.max(
			reserve.lines,
			tasks * 2 * EVENT_LEDGER_FINISH_TASK_PAYLOAD.lines,
		),
	};
}

export class EventLedgerRoomError extends Error {
	readonly errorCode = EVENT_LEDGER_INSUFFICIENT_ROOM_CODE;
}

function finishMessage(
	kind: EventLedgerRoomKind,
	finishAvailable: boolean,
): string {
	if (finishAvailable) {
		return kind === "new"
			? "`evidence`, `d` and `c` still work inside the finish reserve"
			: "smaller `evidence`, `d` and `c` payloads still work inside the finish reserve";
	}
	return "no lifecycle command can safely append";
}

export function assertLedgerRoom(
	root: string,
	kind: EventLedgerRoomKind,
	taskCount = 1,
): void {
	const reserve = eventLedgerRoomRequirement(kind, taskCount);
	const usage = measureEventLedgerUsage(root, reserve.lines);
	const freeBytes = Math.max(0, EVENT_LEDGER_LIMITS.maxBytes - usage.bytes);
	const freeLines = Math.max(0, EVENT_LEDGER_LIMITS.maxLines - usage.lines);
	if (freeBytes >= reserve.bytes && freeLines >= reserve.lines) return;
	const finishReserve = EVENT_LEDGER_ROOM_RESERVES.finish;
	const finishAvailable =
		freeBytes >= finishReserve.bytes && freeLines >= finishReserve.lines;
	const file = resolveProjectPaths(root).eventsFile;
	throw new EventLedgerRoomError(
		`${EVENT_LEDGER_INSUFFICIENT_ROOM_CODE}: ${file} uses ${usage.bytes}/${EVENT_LEDGER_LIMITS.maxBytes} bytes and ${usage.lines}/${EVENT_LEDGER_LIMITS.maxLines} lines (${freeBytes} bytes, ${freeLines} lines free); nothing was changed; ${finishMessage(kind, finishAvailable)}; tell the owner; rotation design: ${EVENT_LEDGER_ROTATION_DESIGN_PATH} (${EVENT_LEDGER_ROTATION_ISSUE_URL})`,
	);
}

export function assertLedgerRoomInSessionLock(
	root: string,
	session: string,
	kind: EventLedgerRoomKind,
	taskCount = 1,
): void {
	withSessionLock(root, session, () => assertLedgerRoom(root, kind, taskCount));
}
