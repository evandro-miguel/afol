export function featureState(input: { count: number; enabled: boolean }) {
	if (!input.enabled)
		return { enabled: false, count: input.count, status: "disabled" };
	return { enabled: true, count: input.count + 1, status: "active" };
}
