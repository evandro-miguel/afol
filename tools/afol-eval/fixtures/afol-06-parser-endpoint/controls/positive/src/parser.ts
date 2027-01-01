export type EventRecord = {
	level: "INFO" | "WARN" | "ERROR";
	timestamp: string;
	message: string;
};
const LEVELS = new Set(["INFO", "WARN", "ERROR"]);
export function parseEventLine(line: string): EventRecord | null {
	const [level, timestamp, ...messageParts] = line.split("|");
	const message = messageParts.join("|").trim();
	if (
		!level ||
		!LEVELS.has(level) ||
		!timestamp ||
		Number.isNaN(Date.parse(timestamp)) ||
		!message
	)
		return null;
	return { level: level as EventRecord["level"], timestamp, message };
}
