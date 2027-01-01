import { type SearchableItem, searchItems } from "./search";

export function searchRoute(items: SearchableItem[], query: string) {
	return { status: 200, body: searchItems(items, query) };
}
