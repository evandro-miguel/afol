export type CanonicalAssets = {
	version: number;
	assets: Array<{ id: string; path: string; bytes: number; tags: string[] }>;
};
export function rebuildIndex(_canonical: CanonicalAssets) {
	return { version: 1, count: 0, byId: {} };
}
