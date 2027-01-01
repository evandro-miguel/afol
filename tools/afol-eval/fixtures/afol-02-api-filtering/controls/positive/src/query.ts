export type ItemQuery = {
	active?: boolean;
	q?: string;
	sort?: "name" | "priority";
	limit?: number;
};

export function parseItemQuery(input: Record<string, string>): ItemQuery {
	const query: ItemQuery = {};
	if (input.active === "true") query.active = true;
	if (input.active === "false") query.active = false;
	if (typeof input.q === "string" && input.q.trim())
		query.q = input.q.trim().toLowerCase();
	if (input.sort === "name" || input.sort === "priority")
		query.sort = input.sort;
	const limit = Number.parseInt(input.limit ?? "", 10);
	if (Number.isSafeInteger(limit) && limit > 0)
		query.limit = Math.min(100, limit);
	return query;
}
