import { dlopen, ptr } from "bun:ffi";
import { expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runBootstrapCommand } from "../commands/bootstrap";
import { runUpdateCommand } from "../commands/update";
import {
	ADAPTER_DEFINITIONS,
	mutateAdapters,
} from "../services/adapter/antigravity";
import { migrateAdm } from "../services/adm/migrator";
import { atomicWriteText } from "../services/io/atomic";
import {
	loadMutationJournal,
	mutationJournalPath,
} from "../services/mutations/journal";
import { runMoveMutation } from "../services/mutations/move";
import {
	runPatchMutation,
	undoPatchMutation,
} from "../services/mutations/patch";
import { normalizeHash } from "../services/mutations/shared";
import {
	closeSession,
	completeObservedTasks,
	doneTask,
	newWorkstream,
	recordEvidence,
	startTask,
	transitionTask,
} from "../services/workbench/lifecycle";

// A named group with no rights gives the fixture a nontrivial POSIX ACL.
function mark(path: string, kind: string) {
	const lib = dlopen("libc.so.6", {
		setxattr: { args: ["ptr", "ptr", "ptr", "usize", "int"], returns: "int" },
	});
	try {
		const stats = statSync(path);
		const acl = kind !== "user";
		const name = Buffer.from(
			`${acl ? `system.posix_acl_${kind}` : "user.afol_test"}\0`,
		);
		const bytes = acl ? Buffer.alloc(44) : Buffer.from("fixture");
		if (acl) {
			bytes.writeUInt32LE(2);
			for (const [i, tag] of [1, 4, 8, 16, 32].entries()) {
				bytes.writeUInt16LE(tag, 4 + i * 8);
				bytes.writeUInt16LE(
					(stats.mode >> ([6, 3, 0, 3, 0][i] ?? 0)) & (tag === 8 ? 0 : 7),
					6 + i * 8,
				);
				bytes.writeUInt32LE(tag === 8 ? stats.gid : 0xffffffff, 8 + i * 8);
			}
		}
		const target = Buffer.from(`${path}\0`);
		expect(
			lib.symbols.setxattr(ptr(target), ptr(name), ptr(bytes), bytes.length, 0),
		).toBe(0);
	} finally {
		lib.close();
	}
}
for (const scenario of [
	"update-default",
	"atomic-parent",
	"atomic",
	"access",
	"user",
	"default",
	"apply",
	"rollback",
	"journal",
	"recovery",
]) {
	test.skipIf(process.platform !== "linux")(
		`metadata refusal before writes: ${scenario}`,
		async () => {
			const root = mkdtempSync(join(tmpdir(), "metadata-check-"));
			const saved = process.env.AFOL_TEST;
			try {
				process.env.AFOL_TEST = "1";
				const ignore = join(root, ".gitignore");
				writeFileSync(ignore, "project-only\n");
				if (scenario === "atomic-parent") {
					mark(root, "default");
					expect(() =>
						atomicWriteText(join(root, "new", "file"), "test"),
					).toThrow("AFOL_METADATA_UNSUPPORTED");
					expect(readdirSync(root)).toEqual([".gitignore"]);
					return;
				}
				if (scenario === "atomic") {
					mark(ignore, "access");
					const before = statSync(ignore);
					expect(() => atomicWriteText(ignore, "replacement")).toThrow(
						"AFOL_METADATA_UNSUPPORTED",
					);
					expect(statSync(ignore).ino).toBe(before.ino);
					return;
				}
				if (["access", "user", "default"].includes(scenario)) {
					mark(scenario === "default" ? root : ignore, scenario);
					const before = statSync(ignore);
					expect(await runBootstrapCommand([root])).toBe(2);
					expect(statSync(ignore).ino).toBe(before.ino);
					expect(readFileSync(ignore, "utf8")).toBe("project-only\n");
					expect(readdirSync(root)).toEqual([".gitignore"]);
					return;
				}
				mkdirSync(join(root, ".agents"));
				const lock = join(root, ".agents/lock.json");
				writeFileSync(
					lock,
					JSON.stringify({ schema_version: 1, revision: "old", locked: true }),
				);
				writeFileSync(
					join(root, ".agents/manifest.json"),
					JSON.stringify({ version: 1, commands: { status: ["s", "status"] } }),
				);
				const run = async (args: string[]) => {
					const logs: string[] = [];
					const code = await runUpdateCommand(
						[...args, "--reason", "metadata test", "--json"],
						root,
						{ stdout: (s) => logs.push(s), stderr: (s) => logs.push(s) },
					);
					return { code, text: logs.join("\n") };
				};
				const apply = ["apply", "--allow-unbound-context"];
				const journal = mutationJournalPath(root);
				if (scenario === "update-default") {
					mark(root, "default");
					const before = readdirSync(root).sort();
					const result = await run(apply);
					expect(result.text).toContain("AFOL_METADATA_UNSUPPORTED");
					expect(readdirSync(root).sort()).toEqual(before);
					return;
				}
				let args = apply;
				if (scenario !== "apply") {
					const result = await run(apply);
					expect(result.code).toBe(0);
					if (scenario === "recovery") {
						const rows = readFileSync(journal, "utf8")
							.trim()
							.split("\n")
							.filter((s) => JSON.parse(s).status === "prepared");
						writeFileSync(journal, `${rows.join("\n")}\n`);
					} else
						args = [
							"rollback",
							"--batch-id",
							JSON.parse(result.text).data.batch_id,
						];
				}
				const target = scenario === "journal" ? journal : lock;
				mark(target, "access");
				const before = statSync(target);
				const original = readFileSync(lock);
				const history = existsSync(journal) ? readFileSync(journal) : null;
				const result = await run(args);
				expect(result.code).not.toBe(0);
				expect(result.text).toContain("AFOL_METADATA_UNSUPPORTED");
				expect(statSync(target).ino).toBe(before.ino);
				expect(readFileSync(lock)).toEqual(original);
				expect(existsSync(journal) ? readFileSync(journal) : null).toEqual(
					history,
				);
			} finally {
				if (saved === undefined) delete process.env.AFOL_TEST;
				else process.env.AFOL_TEST = saved;
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
}

// Keep mocked libc bindings out of the process running the real ACL fixtures.
test.skipIf(process.platform !== "linux")(
	"missing libc, failed inspection and opaque file labels stop replacement",
	() => {
		const result = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
import * as ffi from "bun:ffi";
import {spyOn} from "bun:test";
import {strict as assert} from "node:assert";
let loadFailed=true;
let size=-1;
spyOn(ffi,"dlopen").mockImplementation(()=>{
 if(loadFailed)throw new Error("missing libc");
 return {symbols:{llistxattr:()=>size}};
});
const {assertReplacementMetadata}=await import("./cli/services/io/replacement-metadata");
const check=()=>assertReplacementMetadata("package.json");
assert.throws(check,/AFOL_METADATA_UNSUPPORTED: cannot inspect/);
loadFailed=false;
assert.throws(check,/AFOL_METADATA_UNSUPPORTED: cannot inspect/);
size=17;
assert.throws(check,/AFOL_METADATA_UNSUPPORTED: .*extended attributes/);
size=0;
check();
`,
			],
			{ cwd: join(import.meta.dir, "../.."), stderr: "pipe" },
		);
		expect(result.exitCode, result.stderr.toString()).toBe(0);
	},
);

for (const key of ["taskPath", "planPath", "logPath", "canonical"] as const) {
	test.skipIf(process.platform !== "linux")(
		`close checks metadata only for writes: ${key}`,
		() => {
			const root = mkdtempSync(join(tmpdir(), "close-metadata-"));
			try {
				const created = newWorkstream(root, "protected close", {
					noSpecRequiredReason: "fixture",
				});
				const task = { session: created.session, taskId: "T-01" };
				startTask(root, task);
				recordEvidence(root, {
					...task,
					command: "bun test",
					result: "passed",
					exitCode: 0,
					provenance: "observed",
				});
				transitionTask(root, { ...task, state: "implemented_untested" });
				transitionTask(root, {
					...task,
					state: "tested_needs_spec_validation",
				});
				doneTask(root, task);
				if (key === "canonical") {
					const log = "# Log\n## Summary\n\ndone\n";
					writeFileSync(created.logPath, log);
					mark(created.logPath, "access");
					const inode = statSync(created.logPath).ino;
					closeSession(root, created.session);
					expect(statSync(created.logPath).ino).toBe(inode);
					expect(readFileSync(created.logPath, "utf8")).toBe(log);
					return;
				}
				mark(created[key], "access");
				const snapshot = () =>
					[created.taskPath, created.planPath, created.logPath].map((p) => [
						statSync(p).ino,
						readFileSync(p),
					]);
				const before = snapshot();
				expect(() =>
					closeSession(root, created.session, { summary: "done" }),
				).toThrow("AFOL_METADATA_UNSUPPORTED");
				expect(
					existsSync(
						join(created.sessionDir, `${created.session}_report_01.md`),
					),
				).toBe(false);
				expect(snapshot()).toEqual(before);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
}

for (const scenario of [
	"batch",
	"ledger",
	"carry",
	"session-default",
	"workbench-default",
	"active-pointer",
	"active-default",
]) {
	test.skipIf(process.platform !== "linux")(
		`protected workbench leaves state intact: ${scenario}`,
		() => {
			const root = mkdtempSync(join(tmpdir(), "protected-workbench-"));
			try {
				const created = newWorkstream(root, "protected workbench", {
					featureId: "F-30",
					parentSpec: "carry-open-spec",
					tasks: ["one", "two"],
				});
				const { session, sessionDir, taskPath, evidencePath } = created;
				const wb = dirname(sessionDir);
				startTask(root, { session, taskId: "T-01" });
				startTask(root, { session, taskId: "T-02" });
				if (scenario === "ledger") {
					recordEvidence(root, {
						session,
						taskId: "T-01",
						command: "previous",
						result: "failed",
						exitCode: 1,
						provenance: "observed",
					});
					mark(evidencePath, "access");
				} else if (scenario === "workbench-default") mark(wb, "default");
				else if (scenario === "session-default") mark(sessionDir, "default");
				else if (scenario === "active-pointer")
					mark(created.activeSessionPath, "access");
				else if (scenario === "active-default")
					mark(dirname(created.activeSessionPath), "default");
				else mark(taskPath, "access");
				const snapshot = () => [
					readdirSync(wb).sort(),
					readFileSync(created.activeSessionPath),
					readdirSync(sessionDir).sort(),
					readFileSync(taskPath),
					existsSync(evidencePath) ? readFileSync(evidencePath) : null,
				];
				const before = snapshot();
				const run = () =>
					scenario === "batch" || scenario === "ledger"
						? completeObservedTasks(root, {
								session,
								taskIds: ["T-01", "T-02"],
								command: "bun test",
								exitCode: 0,
							})
						: closeSession(root, session, {
								carryOpen: true,
								reason: "carry test",
							});
				expect(run).toThrow("AFOL_METADATA_UNSUPPORTED");
				expect(snapshot()).toEqual(before);
			} finally {
				rmSync(root, { force: true, recursive: true });
			}
		},
	);
}

for (const scenario of ["patch", "undo", "undo-create", "overwrite"]) {
	test.skipIf(process.platform !== "linux")(
		`protected mutation refuses before journal preparation: ${scenario}`,
		() => {
			const root = mkdtempSync(join(tmpdir(), "protected-mutation-"));
			try {
				const path = "target.md";
				const target = join(root, path);
				const args = {
					command: "pt" as const,
					path,
					appendText: "new",
					session: "example",
					taskId: "T-01",
					reason: "test",
					json: false,
					dryRun: false,
				};
				if (scenario !== "undo-create") writeFileSync(target, "old");
				const undo = scenario.startsWith("undo");
				if (undo) runPatchMutation(args, root);
				const record = loadMutationJournal(root).find(
					(r) => r.status === "committed",
				);
				const journal = mutationJournalPath(root);
				const history = () =>
					existsSync(journal) ? readFileSync(journal) : null;
				const previous = history();
				writeFileSync(join(root, "other.md"), "from");
				mark(target, "access");
				const before = statSync(target).ino;
				const action = () => {
					if (scenario === "overwrite")
						return runMoveMutation(
							{
								...args,
								command: "mv",
								path: "other.md",
								destinationPath: path,
								expectedDestinationExists: true,
								expectedDestinationHash: normalizeHash("old"),
							},
							root,
						);
					if (undo && record)
						return undoPatchMutation({ ...args, command: "ud" }, record, root);
					return runPatchMutation(args, root);
				};
				expect(action).toThrow("AFOL_METADATA_UNSUPPORTED");
				expect(history()).toEqual(previous);
				expect(statSync(target).ino).toBe(before);
				expect(
					runPatchMutation({ ...args, path: "other.md" }, root).status,
				).toBe("write");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
}
for (const scenario of ["config", "rule", "both"]) {
	test.skipIf(process.platform !== "linux")(
		`protected adapter disable preserves originals: ${scenario}`,
		() => {
			const root = mkdtempSync(join(tmpdir(), "adapter-refusal-"));
			try {
				mkdirSync(join(root, ".afol"));
				const config = join(root, ".afol/config.json");
				writeFileSync(
					config,
					JSON.stringify({ schema_version: 1, project: { name: "test" } }),
				);
				writeFileSync(join(root, "AGENTS.md"), "# Project\n");
				mutateAdapters(root, ["antigravity"], "enable", false);
				const rule = join(root, ADAPTER_DEFINITIONS.antigravity.mirrorPath);
				if (scenario !== "rule") mark(config, "access");
				if (scenario !== "config") mark(rule, "user");
				const snapshot = () =>
					[config, rule].map((p) => [
						statSync(p).ino,
						statSync(p, { bigint: true }).ctimeNs,
						readFileSync(p),
					]);
				const before = snapshot();
				expect(
					mutateAdapters(root, ["antigravity"], "sync", false)[0]?.outcome,
				).toBe("unchanged");
				expect(snapshot()).toEqual(before);
				expect(() =>
					mutateAdapters(root, ["antigravity"], "disable", false),
				).toThrow("AFOL_METADATA_UNSUPPORTED");
				expect(snapshot()).toEqual(before);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
}

for (const protectedPath of ["destination", "archive"]) {
	test.skipIf(process.platform !== "linux")(
		`migration checks ${protectedPath} before first replacement`,
		() => {
			const root = mkdtempSync(join(tmpdir(), "protected-adm-"));
			try {
				const source = join(root, "docs/arc/SPECS");
				const dest = join(root, ".afol/adm/specs");
				const archive = join(root, ".afol/adm/migrations");
				for (const dir of [source, dest, archive])
					mkdirSync(dir, { recursive: true });
				for (const name of ["a.md", "b.md"]) {
					writeFileSync(join(source, name), "new");
					writeFileSync(join(dest, name), "old");
				}
				if (protectedPath === "archive") mark(archive, "default");
				else mark(join(dest, "b.md"), "access");
				const before = statSync(join(dest, "a.md")).ino;
				expect(() => migrateAdm(root)).toThrow("AFOL_METADATA_UNSUPPORTED");
				expect(readFileSync(join(dest, "a.md"), "utf8")).toBe("old");
				expect(statSync(join(dest, "a.md")).ino).toBe(before);
				expect(readdirSync(archive)).toEqual([]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
}

test.skipIf(process.platform !== "linux")(
	"bootstrap refuses to split hard links on successful replacement",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "managed-alias-"));
		try {
			const path = join(root, ".gitignore");
			const alias = join(root, "alias");
			writeFileSync(path, "local-rule\n");
			linkSync(path, alias);
			expect(await runBootstrapCommand([root])).toBe(2);
			expect(statSync(path).ino).toBe(statSync(alias).ino);
			expect(readFileSync(path, "utf8")).toBe("local-rule\n");
			expect(readdirSync(root).sort()).toEqual([".gitignore", "alias"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
