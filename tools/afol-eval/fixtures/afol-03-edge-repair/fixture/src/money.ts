export function parseMoneyToCents(input: string): number {
	let normalized = input.trim().replaceAll(",", "");
	if (normalized.startsWith("$")) normalized = normalized.slice(1);
	const value = Number.parseFloat(normalized);
	if (!Number.isFinite(value)) throw new Error("invalid money");
	return Math.round(value * 100);
}
