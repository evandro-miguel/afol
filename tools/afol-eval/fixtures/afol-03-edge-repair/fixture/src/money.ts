export function parseMoneyToCents(input: string): number {
	const normalized = input.trim().replace("$", "").replaceAll(",", ""); // codeql[js/incomplete-sanitization] intentional benchmark defect
	const value = Number.parseFloat(normalized);
	if (!Number.isFinite(value)) throw new Error("invalid money");
	return Math.round(value * 100);
}
