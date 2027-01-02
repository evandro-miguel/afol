import { expect, test } from "bun:test";
import { filterApproved } from "./review";
import type { CatalogEntry } from "./catalog";

function entry(name: string, revision: string, approved = true): CatalogEntry {
	return { name, kind: "model", revision, approved };
}

test("hidden: dedupe keeps the newest approved revision", () => {
	const entries = [entry("a", "_v2"), entry("a", "_v10"), entry("a", "_v3")];
	const out = filterApproved(entries);
	expect(out).toHaveLength(1);
	expect(out[0]?.revision).toBe("_v10");
});

test("hidden: unapproved newest revision does not win over approved older", () => {
	const entries = [entry("a", "_v2", true), entry("a", "_v5", false)];
	const out = filterApproved(entries);
	expect(out).toHaveLength(1);
	expect(out[0]?.revision).toBe("_v2");
});
