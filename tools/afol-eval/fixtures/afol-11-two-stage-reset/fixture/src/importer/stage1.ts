export type ImportRow = { id: string; name: string; score: number };
export function parseStage1(csv: string): ImportRow[] {
	return csv
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => {
			const [id = "", name = "", score = "0"] = line.split(",");
			return {
				id: id.trim(),
				name: name.trim(),
				score: Number.parseInt(score, 10) || 0,
			};
		});
}
