export type EventRecord = {
	level: "INFO" | "WARN" | "ERROR";
	timestamp: string;
	message: string;
};
export function parseEventLine(_line: string): EventRecord | null {
	return null;
}
