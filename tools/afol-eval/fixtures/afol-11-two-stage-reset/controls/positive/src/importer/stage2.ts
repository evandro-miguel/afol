import type { ImportRow } from "./stage1";
export function finalizeRows(rows: ImportRow[]): ImportRow[] {
	const seen = new Set<string>();
	return rows
		.filter((row) => {
			if (seen.has(row.id)) return false;
			seen.add(row.id);
			return true;
		})
		.map((row) => ({ ...row, name: row.name.normalize("NFC") }))
		.sort((a, b) => a.id.localeCompare(b.id));
}
