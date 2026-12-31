import { type Item, loadItems } from "./persistence";
import { parseItemQuery } from "./query";

export function listItems(input: Record<string, string> = {}): Item[] {
	parseItemQuery(input);
	return loadItems();
}
