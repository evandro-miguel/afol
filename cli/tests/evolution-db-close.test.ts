import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evolutionDbPath, openEvolutionDb } from "../services/evolution";
import { leasedDatabaseClose } from "../services/evolution/db";
import { removeEvolutionTestRoot } from "./evolution-test-support";

test("closing an initialized evolution database releases its project directory", () => {
	const root = mkdtempSync(join(tmpdir(), "evolution-db-close-"));
	const db = openEvolutionDb(evolutionDbPath(root));
	db.close();
	expect(() => removeEvolutionTestRoot(root)).not.toThrow();
});

test("leased close retries a failed strict close and releases exactly once", () => {
	const calls: string[] = [];
	const close = leasedDatabaseClose(
		(strict) => {
			calls.push(String(strict));
			if (calls.length === 1) throw new Error("busy");
		},
		() => calls.push("released"),
	);
	expect(close).toThrow("busy");
	expect(calls).toEqual(["true"]);
	close();
	close();
	expect(calls).toEqual(["true", "true", "released"]);
});

test("strict close finalizes a partially consumed statement", () => {
	const root = mkdtempSync(join(tmpdir(), "evolution-db-close-"));
	const db = openEvolutionDb(evolutionDbPath(root));
	const rows = db.query("SELECT 1 AS n UNION ALL SELECT 2").iterate();
	expect(rows.next().done).toBe(false);
	db.close();
	db.close();
	expect(() => removeEvolutionTestRoot(root)).not.toThrow();
});
