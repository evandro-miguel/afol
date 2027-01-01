export function parseMoneyToCents(input: string): number {
	let normalized = input.trim();
	let negative = false;
	if (/^\(.+\)$/.test(normalized)) {
		negative = true;
		normalized = normalized.slice(1, -1).trim();
	}
	if (normalized.startsWith("-")) {
		negative = true;
		normalized = normalized.slice(1).trim();
	}
	if (normalized.startsWith("$")) normalized = normalized.slice(1).trim();
	normalized = normalized.replaceAll(",", "");
	if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) throw new Error("invalid money");
	const [whole, fraction = ""] = normalized.split(".");
	const cents =
		Number.parseInt(whole, 10) * 100 +
		Number.parseInt((fraction + "00").slice(0, 2), 10);
	return negative ? -cents : cents;
}
