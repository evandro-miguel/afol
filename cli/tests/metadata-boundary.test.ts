import { dlopen, ptr } from "bun:ffi";
import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBootstrapCommand } from "../commands/bootstrap";
import { runUpdateCommand } from "../commands/update";
import { atomicWriteText } from "../services/io/atomic";
import { mutationJournalPath } from "../services/mutations/journal";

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
