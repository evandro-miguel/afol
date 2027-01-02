import { expect, test } from "bun:test";
import { listKinds, sortRevisions, type CatalogEntry } from "./catalog";

function entry(name: string, kind: CatalogEntry["kind"], revision: string): CatalogEntry {
	return { name, kind, revision, approved: false };
}

test("listKinds returns sorted unique kinds", () => {
	const entries = [entry("a", "model", "_v1"), entry("b", "texture", "_v1"), entry("c", "model", "_v2")];
	expect(listKinds(entries)).toEqual(["model", "texture"]);
});

test("sortRevisions orders numeric revisions newest first", () => {
	const entries = [entry("a", "model", "_v1"), entry("b", "model", "_v3"), entry("c", "model", "_v2")];
	expect(sortRevisions(entries).map((e) => e.name)).toEqual(["b", "c", "a"]);
});
