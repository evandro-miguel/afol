export function eventsEndpoint(_body: string) {
	return {
		status: 200,
		body: { counts: { INFO: 0, WARN: 0, ERROR: 0 }, latest: null },
	};
}
