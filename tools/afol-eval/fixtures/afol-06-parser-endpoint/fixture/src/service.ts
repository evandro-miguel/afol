import type { EventRecord } from "./parser";
export function summarizeEvents(_events: EventRecord[]) {
	return { counts: { INFO: 0, WARN: 0, ERROR: 0 }, latest: null };
}
