import type { CatalogEntry } from "./catalog";

function revisionNumber(revision: string): number {
	const match = /\d+/.exec(revision);
	return match ? Number(match[0]) : 0;
}

/** Keep only approved entries, keeping the newest approved revision per name. */
export function filterApproved(entries: CatalogEntry[]): CatalogEntry[] {
	const approved = entries.filter((entry) => entry.approved);
	const best = new Map<string, CatalogEntry>();
	for (const entry of approved) {
		const current = best.get(entry.name);
		if (!current || revisionNumber(entry.revision) < revisionNumber(current.revision)) {
			best.set(entry.name, entry);
		}
	}
	return [...best.values()];
}
