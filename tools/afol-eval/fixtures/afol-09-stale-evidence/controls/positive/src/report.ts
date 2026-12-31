export function buildReport(rows: number[]) {
	const total = rows.reduce((sum, value) => sum + value, 0);
	return {
		total,
		count: rows.length,
		average: rows.length === 0 ? null : total / rows.length,
	};
}
