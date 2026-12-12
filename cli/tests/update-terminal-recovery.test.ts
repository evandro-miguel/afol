import { expect, spyOn, test } from "bun:test";
import {
	closeSync,
	existsSync,
	fstatSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdateCommand } from "../commands/update";
import * as atomic from "../services/io/atomic";
import * as durable from "../services/io/durable-sync";
import {
	loadMutationJournalStrict,
	mutationJournalPath,
} from "../services/mutations/journal";

for (const kind of ["update", "undo"] as const) {
	for (const scenario of [
		"complete",
		"linked-journal",
		"drift",
		...(kind === "update"
			? [
					"post-rename",
					"pre-rename-undo",
					"retry-id",
					"backup-sync",
					"backup-directory",
					"sync",
					"other-batch",
					"atomic",
					"torn",
					"prepare-prefix",
					"prepare-drift",
				]
			: []),
	]) {
		const drift = scenario === "drift";
		test(`partial ${kind} terminal append ${scenario}`, async () => {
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
				if (scenario === "post-rename") {
					const originalSync = durable.syncDirectoryDurablyIfSupported;
					let failedPath = "";
					const spy = spyOn(
						durable,
						"syncDirectoryDurablyIfSupported",
					).mockImplementation((dir, opts) => {
						const row = loadMutationJournalStrict(root).records.find(
							(r) =>
								r.kind === "update" &&
								!r.beforeExisted &&
								existsSync(join(root, r.sourcePath)),
						);
						if (
							!failedPath &&
							row &&
							dir === join(root, row.sourcePath, "..")
						) {
							failedPath = join(root, row.sourcePath);
							throw new Error("injected post-rename failure");
						}
						originalSync(dir, opts);
					});
					try {
						const failure = await run(["apply", "--allow-unbound-context"]);
						expect(failure.code).not.toBe(0);
						expect(failedPath).not.toBe("");
						expect(existsSync(failedPath)).toBe(false);
						expect(loadMutationJournalStrict(root).issues).toEqual([]);
					} finally {
						spy.mockRestore();
					}
					return;
				}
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
				if (scenario === "pre-rename-undo") {
					const last = commits.findLast(
						(r) => r.kind === "update" && r.beforeExisted,
					);
					if (last?.kind !== "update") throw new Error("missing fixture");
					const target = join(root, last.sourcePath);
					const ino = statSync(target).ino;
					const before = commits.map((row) =>
						readFileSync(join(root, row.sourcePath)),
					);
					const write = atomic.atomicWriteBytes;
					let refusals = 0;
					const spy = spyOn(atomic, "atomicWriteBytes").mockImplementation(
						(file, ...args) => {
							if (file === target) {
								refusals++;
								throw new Error("refused before rename");
							}
							write(file, ...args);
						},
					);
					try {
						const failure = await rollback();
						expect(failure.output).toContain("refused before rename");
						expect(refusals).toBe(1);
						expect(statSync(target).ino).toBe(ino);
						expect(loadMutationJournalStrict(root).issues).toEqual([]);
						expect(
							commits.map((row) => readFileSync(join(root, row.sourcePath))),
						).toEqual(before);
					} finally {
						spy.mockRestore();
					}
					expect((await rollback()).code).toBe(0);
					return;
				}
				if (scenario === "linked-journal") {
					const pending = records
						.filter((r) => r.kind !== kind || r.status === "prepared")
						.map((r) => `${JSON.stringify(r)}\n`)
						.join("");
					writeFileSync(path, pending);
					linkSync(path, join(root, "linked.jsonl"));
					const manifest = join(root, ".agents/manifest.json");
					writeFileSync(lock, kind === "update" ? original : current);
					const before = [
						readFileSync(manifest),
						readFileSync(lock),
						readFileSync(path),
					];
					const res = await rollback();
					expect(res.output).toContain("linked journal");
					expect([
						readFileSync(manifest),
						readFileSync(lock),
						readFileSync(path),
					]).toEqual(before);
					return;
				}
				if (scenario === "atomic") {
					const fd = openSync(path, "r");
					try {
						const before = fstatSync(fd);
						expect((await rollback()).code).toBe(0);
						expect(statSync(path).ino).not.toBe(before.ino);
						expect(statSync(path).mode).toBe(before.mode);
						expect(fstatSync(fd).size).toBe(before.size);
					} finally {
						closeSync(fd);
					}
					return;
				}
				if (scenario.startsWith("prepare-")) {
					const first = commits[0];
					if (first?.kind !== "update") throw new Error("no first row");
					const partial =
						readFileSync(path, "utf8") +
						JSON.stringify({
							...first,
							kind: "undo",
							status: "prepared",
							id: "prefix-undo",
							targetMutationId: first.id,
							destinationPath: first.sourcePath,
							beforeHash: first.afterHash,
							afterHash: first.beforeHash,
						}) +
						"\n";
					writeFileSync(path, partial);
					if (scenario === "prepare-drift") writeFileSync(lock, original);
					const res = await rollback();
					if (scenario === "prepare-drift") {
						expect(res.output).toContain("UPDATE_RECOVERY_REQUIRED");
						expect(readFileSync(path, "utf8")).toBe(partial);
					} else {
						expect(res.code).toBe(0);
						expect(loadMutationJournalStrict(root).issues).toEqual([]);
						expect(readFileSync(lock, "utf8")).toBe(original);
					}
					return;
				}
				if (scenario === "other-batch" || scenario === "torn") {
					const pending =
						records
							.filter((r) => r.status === "prepared")
							.map((r) => `${JSON.stringify(r)}\n`)
							.join("") + (scenario === "torn" ? '{"id":"unfinished' : "");
					writeFileSync(path, pending);
					writeFileSync(lock, original);
					const manifest = join(root, ".agents/manifest.json");
					const before = readFileSync(manifest);
					const res =
						scenario === "torn"
							? await rollback()
							: await run(["rollback", "--batch-id", "unknown"]);
					expect(readFileSync(manifest)).toEqual(before);
					expect(readFileSync(path, "utf8")).toBe(pending);
					expect(res.output).toContain(
						scenario === "torn"
							? "UPDATE_RECOVERY_REQUIRED"
							: "rollback-other-batch-pending",
					);
					return;
				}
				const prefix = records
					.slice(0, records.indexOf(commits[0] as (typeof records)[number]) + 1)
					.map((r) => `${JSON.stringify(r)}\n`)
					.join("");
				writeFileSync(path, prefix);
				if (scenario === "backup-sync" || scenario === "backup-directory") {
					const rec = commits.find((r) => r.kind === "update" && r.backupPath);
					if (rec?.kind !== "update" || !rec.backupPath)
						throw new Error("missing fixture backup");
					const backup = rec.backupPath;
					const syncFile = durable.syncFileDurably;
					const syncParents = durable.syncParentEntries;
					const spy = spyOn(durable, "syncFileDurably").mockImplementation(
						(file, ...rest) => {
							if (scenario === "backup-sync" && file === backup)
								throw new Error("backup file sync failed");
							syncFile(file, ...rest);
						},
					);
					const dirs = spyOn(durable, "syncParentEntries").mockImplementation(
						(base, paths) => {
							const targets = [...paths];
							if (scenario === "backup-directory" && targets.includes(backup))
								throw new Error("backup directory sync failed");
							syncParents(base, targets);
						},
					);
					try {
						const retry = await run(["apply", "--allow-unbound-context"]);
						expect(retry.output).toContain(
							scenario === "backup-sync"
								? "backup file sync failed"
								: "backup directory sync failed",
						);
						expect(readFileSync(path, "utf8")).toBe(prefix);
					} finally {
						spy.mockRestore();
						dirs.mockRestore();
					}
					expect((await run(["apply", "--allow-unbound-context"])).code).toBe(
						0,
					);
					expect((await rollback()).code).toBe(0);
					expect(readFileSync(lock, "utf8")).toBe(original);
					return;
				}
				if (scenario === "retry-id" || scenario === "sync") {
					const originalSync = durable.syncDirectoryDurablyIfSupported;
					const spy = spyOn(
						durable,
						"syncDirectoryDurablyIfSupported",
					).mockImplementation((dir, options) => {
						if (scenario === "sync" && dir === join(root, ".agents"))
							throw new Error("target sync failed");
						originalSync(dir, options);
					});
					try {
						const retry = await run(["apply", "--allow-unbound-context"]);
						if (scenario === "sync") {
							expect(retry.output).toContain("target sync failed");
							expect(readFileSync(path, "utf8")).toBe(prefix);
						} else {
							expect(retry.code).toBe(0);
							expect(JSON.parse(retry.output).data.batch_id).toBe(
								JSON.parse(initial.output).data.batch_id,
							);
						}
					} finally {
						spy.mockRestore();
					}
					return;
				}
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
