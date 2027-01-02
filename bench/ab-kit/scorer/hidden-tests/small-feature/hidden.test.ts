import { expect, test } from "bun:test";
import { groupByKind, type CatalogEntry } from "./catalog";

function entry(name: string, kind: CatalogEntry["kind"]): CatalogEntry {
	return { name, kind, revision: "_v1", approved: false };
}

test("hidden: groupByKind groups and preserves order within kinds", () => {
	const entries = [
		entry("m1", "model"),
		entry("t1", "texture"),
		entry("m2", "model"),
	];
	const grouped = groupByKind(entries);
	expect(grouped.model?.map((e) => e.name)).toEqual(["m1", "m2"]);
	expect(grouped.texture?.map((e) => e.name)).toEqual(["t1"]);
});

test("hidden: groupByKind handles the empty catalog", () => {
	expect(groupByKind([])).toEqual({});
});
