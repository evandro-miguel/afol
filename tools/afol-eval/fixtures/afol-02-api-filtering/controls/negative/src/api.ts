import { type Item, loadItems } from "./persistence";
export function listItems(_input: Record<string, string> = {}): Item[] {
	return loadItems().sort((a, b) => a.priority - b.priority);
}
