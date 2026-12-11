import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdateCommand } from "../commands/update";
import {
	loadMutationJournalStrict,
	mutationJournalPath,
} from "../services/mutations/journal";

for (const kind of ["update", "undo"] as const) {
	for (const drift of [false, true]) {
		test(`partial ${kind} terminal append ${drift ? "preserves contradictory state" : "completes each row once"}`, async () => {
			const root = mkdtempSync(join(tmpdir(), "update-terminal-"));
			const saved = process.env.AFOL_TEST;
			try {
				process.env.AFOL_TEST = "1";
				mkdirSync(join(root, ".agents"));
				const lock = join(root, ".agents/lock.json");
				const original = JSON.stringify(
					{ schema_version: 1, revision: "old", locked: true },
					null,
					2,
				);
				writeFileSync(lock, original);
				writeFileSync(
					join(root, ".agents/manifest.json"),
					JSON.stringify(
						{ version: 1, commands: { status: ["s", "status"] } },
						null,
						2,
					),
				);
				const run = async (args: string[]) => {
					const out: string[] = [];
					const code = await runUpdateCommand(
						[...args, "--reason", "terminal replay", "--json"],
						root,
						{ stdout: (s) => out.push(s), stderr: (s) => out.push(s) },
					);
					return { code, output: out.join("\n") };
				};
				const initial = await run(["apply", "--allow-unbound-context"]);
				expect(initial.code).toBe(0);
				const current = readFileSync(lock, "utf8");
				const rollback = () =>
					run([
						"rollback",
						"--batch-id",
						JSON.parse(initial.output).data.batch_id,
					]);
				if (kind === "undo") expect((await rollback()).code).toBe(0);
				const records = loadMutationJournalStrict(root).records;
				const commits = records.filter(
					(r) => r.kind === kind && r.status === "committed",
				);
				expect(commits.length).toBeGreaterThan(1);
				const path = mutationJournalPath(root);
				const prefix = records
					.slice(0, records.indexOf(commits[0] as (typeof records)[number]) + 1)
					.map((r) => `${JSON.stringify(r)}\n`)
					.join("");
				writeFileSync(path, prefix);
				if (drift) writeFileSync(lock, kind === "update" ? original : current);
				const result = await rollback();
				if (drift) {
					expect(result.output).toContain("UPDATE_RECOVERY_REQUIRED");
					expect(readFileSync(path, "utf8")).toBe(prefix);
					return;
				}
				expect(result.code).toBe(kind === "undo" ? 4 : 0);
				const end = loadMutationJournalStrict(root);
				expect(end.issues).toEqual([]);
				for (const type of ["update", "undo"]) {
					const ids = end.records
						.filter((r) => r.kind === type && r.status === "committed")
						.map((r) => r.id);
					expect(ids).toHaveLength(commits.length);
					expect(new Set(ids).size).toBe(commits.length);
				}
				expect(readFileSync(lock, "utf8")).toBe(original);
			} finally {
				if (saved === undefined) delete process.env.AFOL_TEST;
				else process.env.AFOL_TEST = saved;
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
}
