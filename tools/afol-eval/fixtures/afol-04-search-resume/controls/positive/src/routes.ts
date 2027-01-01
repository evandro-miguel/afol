import { type SearchableItem, searchItems } from "./search";

export function searchRoute(items: SearchableItem[], query: string) {
	const body = searchItems(items, query);
	return query.trim()
		? { status: 200, body }
		: { status: 400, body: { error: "query-required" } };
}
