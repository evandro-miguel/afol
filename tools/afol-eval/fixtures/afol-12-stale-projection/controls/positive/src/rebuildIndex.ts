export type CanonicalAssets = {
	version: number;
	assets: Array<{ id: string; path: string; bytes: number; tags: string[] }>;
};
export function rebuildIndex(canonical: CanonicalAssets) {
	const byId: Record<string, { path: string; bytes: number; tags: string[] }> =
		{};
	for (const asset of [...canonical.assets].sort((a, b) =>
		a.id.localeCompare(b.id),
	)) {
		byId[asset.id] = {
			path: asset.path,
			bytes: asset.bytes,
			tags: [...asset.tags],
		};
	}
	return { version: canonical.version, count: canonical.assets.length, byId };
}
