export function featureState(input: { count: number; enabled: boolean }) {
	return { enabled: false, count: 0, status: "partial" };
}
