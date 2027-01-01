import { type Item, loadItems } from "./persistence";
import { parseItemQuery } from "./query";

function byId(a: Item, b: Item): number {
	return a.id.localeCompare(b.id);
}

export function listItems(input: Record<string, string> = {}): Item[] {
	const query = parseItemQuery(input);
	let rows = loadItems();
	if (query.active !== undefined)
		rows = rows.filter((item) => item.active === query.active);
	if (query.q)
		rows = rows.filter(
			(item) =>
				item.id.toLowerCase().includes(query.q) ||
				item.name.toLowerCase().includes(query.q),
		);
	if (query.sort === "name")
		rows = [...rows].sort((a, b) => a.name.localeCompare(b.name) || byId(a, b));
	if (query.sort === "priority")
		rows = [...rows].sort((a, b) => b.priority - a.priority || byId(a, b));
	return query.limit === undefined ? rows : rows.slice(0, query.limit);
}
