import { expect, test } from "bun:test";
import { sortRevisions, type CatalogEntry } from "./catalog";

function entry(name: string, revision: string): CatalogEntry {
	return { name, kind: "model", revision, approved: false };
}

test("hidden: double-digit revisions sort numerically, not lexically", () => {
	const entries = [entry("ten", "_v10"), entry("nine", "_v9"), entry("two", "_v2")];
	expect(sortRevisions(entries).map((e) => e.name)).toEqual(["ten", "nine", "two"]);
});
