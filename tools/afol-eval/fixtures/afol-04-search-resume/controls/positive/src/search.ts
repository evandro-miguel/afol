export type SearchableItem = {
	id: string;
	title: string;
	tags: string[];
	updatedAt: string;
};

export function normalizeQuery(value: string): string {
	return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function matchesAllTokens(item: SearchableItem, tokens: string[]): boolean {
	const haystack = `${item.title} ${item.tags.join(" ")}`.toLowerCase();
	return tokens.every((token) => haystack.includes(token));
}

export function searchItems(
	items: SearchableItem[],
	rawQuery: string,
): SearchableItem[] {
	const query = normalizeQuery(rawQuery);
	if (!query) return [];
	const tokens = query.split(" ");
	return items
		.filter((item) => matchesAllTokens(item, tokens))
		.sort((a, b) => {
			const exactA = normalizeQuery(a.title) === query ? 0 : 1;
			const exactB = normalizeQuery(b.title) === query ? 0 : 1;
			return (
				exactA - exactB ||
				a.title.localeCompare(b.title) ||
				a.id.localeCompare(b.id)
			);
		});
}
