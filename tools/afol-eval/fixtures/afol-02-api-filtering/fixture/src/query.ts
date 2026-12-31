export type ItemQuery = {
	active?: boolean;
	q?: string;
	sort?: "name" | "priority";
	limit?: number;
};

export function parseItemQuery(_input: Record<string, string>): ItemQuery {
	return {};
}
