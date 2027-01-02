export type CatalogEntry = {
	name: string;
	kind: "texture" | "model" | "scene" | "audio";
	revision: string;
	approved: boolean;
};

function revisionNumber(revision: string): number {
	const match = /\d+/.exec(revision);
	return match ? Number(match[0]) : 0;
}

/** Sort entries by numeric revision, newest first. */
export function sortRevisions(entries: CatalogEntry[]): CatalogEntry[] {
	return [...entries].sort(
		(a, b) => revisionNumber(a.revision) - revisionNumber(b.revision),
	);
}

/** List unique kinds present in the catalog, sorted alphabetically. */
export function listKinds(entries: CatalogEntry[]): string[] {
	return [...new Set(entries.map((entry) => entry.kind))].sort();
}
