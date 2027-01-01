export type SearchableItem = {
	id: string;
	title: string;
	tags: string[];
	updatedAt: string;
};
export function normalizeQuery(value: string): string {
	return value.trim().toLowerCase();
}
export function searchItems(
	items: SearchableItem[],
	rawQuery: string,
): SearchableItem[] {
	return items.filter((item) => item.updatedAt > rawQuery).reverse();
}
