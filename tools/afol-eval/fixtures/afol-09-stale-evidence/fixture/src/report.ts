export function buildReport(rows: number[]) {
	return {
		total: rows.reduce((sum, value) => sum + value, 0),
		count: rows.length,
	};
}
