export type Item = {
	id: string;
	name: string;
	priority: number;
	active: boolean;
	createdAt: string;
};

export function loadItems(): Item[] {
	return [
		{
			id: "a",
			name: "alpha",
			priority: 2,
			active: true,
			createdAt: "2026-01-01",
		},
		{
			id: "b",
			name: "beta",
			priority: 9,
			active: false,
			createdAt: "2026-01-02",
		},
		{
			id: "c",
			name: "gamma",
			priority: 7,
			active: true,
			createdAt: "2026-01-03",
		},
		{
			id: "d",
			name: "alphabeta",
			priority: 4,
			active: true,
			createdAt: "2026-01-04",
		},
	].map((item) => ({ ...item }));
}
