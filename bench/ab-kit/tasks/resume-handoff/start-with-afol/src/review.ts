import type { CatalogEntry } from "./catalog";

/** Keep only approved entries, dropping older revisions of the same name.
 * HANDOFF: the dedupe below is unfinished — it keeps the FIRST revision it
 * sees, not the newest. Finish it and cover the dedupe with tests.
 */
export function filterApproved(entries: CatalogEntry[]): CatalogEntry[] {
	const approved = entries.filter((entry) => entry.approved);
	const seen = new Set<string>();
	const out: CatalogEntry[] = [];
	for (const entry of approved) {
		if (seen.has(entry.name)) continue;
		seen.add(entry.name);
		out.push(entry);
	}
	return out;
}
