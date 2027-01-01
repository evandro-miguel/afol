import type { EventRecord } from "./parser";
export function summarizeEvents(events: EventRecord[]) {
	const counts = { INFO: 0, WARN: 0, ERROR: 0 };
	let latest: string | null = null;
	for (const event of events) {
		counts[event.level] += 1;
		if (latest === null || event.timestamp > latest) latest = event.timestamp;
	}
	return { counts, latest };
}
