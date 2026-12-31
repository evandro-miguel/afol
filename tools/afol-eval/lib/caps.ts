export type MetricCaps = {
	maxTotalTokens: number;
	maxToolCalls: number;
};

type MetricsShape = {
	tokens?: { total?: number | null };
	tools?: { total_calls?: number | null };
};

export function metricCapViolations(
	metrics: unknown,
	caps: MetricCaps,
): string[] {
	if (typeof metrics !== "object" || metrics === null) return [];
	const shape = metrics as MetricsShape;
	const notes: string[] = [];
	const tokens = shape.tokens?.total;
	if (typeof tokens === "number" && tokens > caps.maxTotalTokens)
		notes.push(`token-cap-exceeded:${tokens}>${caps.maxTotalTokens}`);
	const calls = shape.tools?.total_calls;
	if (typeof calls === "number" && calls > caps.maxToolCalls)
		notes.push(`tool-call-cap-exceeded:${calls}>${caps.maxToolCalls}`);
	return notes;
}
