import { resolveProjectPaths } from "../project/paths";
import { EVENT_LEDGER_LIMITS } from "./ledger";

export const EVENT_LEDGER_NEAR_LIMIT_CODE = "EVENT_LEDGER_NEAR_LIMIT";
export const EVENT_LEDGER_ROTATION_DESIGN_PATH =
	"docs/public/event-ledger-rotation-design.md";
export const EVENT_LEDGER_ROTATION_ISSUE_URL =
	"https://github.com/evandro-miguel/afol/issues/83";

export type EventLedgerUsage = {
	bytes: number;
	lines: number;
};

function percent(value: number, limit: number): number {
	return Math.round((value / limit) * 1000) / 10;
}

export function formatEventLedgerNearLimitWarning(
	root: string,
	usage: EventLedgerUsage,
): string | null {
	const bytePercent = percent(usage.bytes, EVENT_LEDGER_LIMITS.maxBytes);
	const linePercent = percent(usage.lines, EVENT_LEDGER_LIMITS.maxLines);
	if (
		usage.bytes < EVENT_LEDGER_LIMITS.maxBytes * 0.75 &&
		usage.lines < EVENT_LEDGER_LIMITS.maxLines * 0.75
	)
		return null;
	const file = resolveProjectPaths(root).eventsFile;
	return `${EVENT_LEDGER_NEAR_LIMIT_CODE}: ${file} is at ${bytePercent.toFixed(1)}% of the byte limit (${usage.bytes}/${EVENT_LEDGER_LIMITS.maxBytes} bytes) and ${linePercent.toFixed(1)}% of the line limit (${usage.lines}/${EVENT_LEDGER_LIMITS.maxLines} lines); tell the owner; rotation design: ${EVENT_LEDGER_ROTATION_DESIGN_PATH} (${EVENT_LEDGER_ROTATION_ISSUE_URL})`;
}
