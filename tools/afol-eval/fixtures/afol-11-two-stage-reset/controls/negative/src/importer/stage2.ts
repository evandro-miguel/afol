import type { ImportRow } from "./stage1";
export function finalizeRows(rows: ImportRow[]): ImportRow[] {
	return rows.reverse();
}
