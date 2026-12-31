export function normalizeInput(
	value: string | null | undefined,
): string | null {
	if (value === null || value === undefined) return null;
	const normalized = value.normalize("NFC").trim().replace(/\s+/g, " ");
	return normalized.length === 0 ? null : normalized;
}
