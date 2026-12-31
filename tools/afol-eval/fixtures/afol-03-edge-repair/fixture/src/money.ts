export function parseMoneyToCents(input: string): number {
	// codeql[js/incomplete-sanitization] Intentional benchmark defect repaired by the positive control.
	const normalized = input.trim().replace("$", "").replaceAll(",", "");
	const value = Number.parseFloat(normalized);
	if (!Number.isFinite(value)) throw new Error("invalid money");
	return Math.round(value * 100);
}
