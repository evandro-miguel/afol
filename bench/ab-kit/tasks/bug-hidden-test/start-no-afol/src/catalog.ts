export type CatalogEntry = {
	name: string;
	kind: "texture" | "model" | "scene" | "audio";
	revision: string; // like "_v3" or "_v12"
	approved: boolean;
};

/** Sort entries by numeric revision, newest first. */
export function sortRevisions(entries: CatalogEntry[]): CatalogEntry[] {
	return [...entries].sort((a, b) => b.revision.localeCompare(a.revision));
}

/** List unique kinds present in the catalog, sorted alphabetically. */
export function listKinds(entries: CatalogEntry[]): string[] {
	return [...new Set(entries.map((entry) => entry.kind))].sort();
}
