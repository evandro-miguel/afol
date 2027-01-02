import { expect, test } from "bun:test";
import { filterApproved } from "./review";
import type { CatalogEntry } from "./catalog";

function entry(name: string, revision: string, approved: boolean): CatalogEntry {
	return { name, kind: "model", revision, approved };
}

test("filterApproved drops unapproved entries", () => {
	const entries = [entry("a", "_v1", true), entry("b", "_v1", false)];
	expect(filterApproved(entries).map((e) => e.name)).toEqual(["a"]);
});
