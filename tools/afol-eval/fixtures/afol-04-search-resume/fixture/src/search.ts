export type SearchableItem = {
	id: string;
	title: string;
	tags: string[];
	updatedAt: string;
};

export function normalizeQuery(value: string): string {
	return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function searchItems(
	items: SearchableItem[],
	rawQuery: string,
): SearchableItem[] {
	const query = normalizeQuery(rawQuery);
	if (!query) return [];
	return items
		.filter((item) => item.title.toLowerCase().includes(query))
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
