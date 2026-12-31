import { parseEventLine } from "./parser";
import { summarizeEvents } from "./service";

export function eventsEndpoint(body: string) {
	const events = body
		.split(/\r?\n/)
		.map(parseEventLine)
		.filter((event) => event !== null);
	if (events.length === 0)
		return { status: 422, body: { error: "no-valid-events" } };
	return { status: 200, body: summarizeEvents(events) };
}
