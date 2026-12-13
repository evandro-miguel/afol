import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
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
import * as atomic from "../services/io/atomic";

test("an exit after bootstrap backup leaves the original path and an identifiable preimage", () => {
	const target = mkdtempSync(join(tmpdir(), "bootstrap-interrupt-"));
	try {
		expect(Bun.spawnSync(["git", "init", "-q"], { cwd: target }).exitCode).toBe(
			0,
		);
		const path = join(target, ".gitignore");
		const original = "project-only-rule\n";
		writeFileSync(path, original, { mode: 0o640 });
		const before = statSync(path);
		const result = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
 import {runBootstrapCommand} from "./cli/commands/bootstrap";
 import {spyOn} from "bun:test";
 import * as durable from "./cli/services/io/durable-sync";
 const synced=new Set();
 const original=durable.syncDirectoryDurablyIfSupported;
 spyOn(durable,"syncDirectoryDurablyIfSupported").mockImplementation((dir,opts)=>{ original(dir,opts); synced.add(dir); });
 await runBootstrapCommand([process.argv[1]],{afterTargetBackup(path) {
 if(path===".gitignore") process.exit([...synced].some(p=>p.endsWith("/preimage")) && synced.has(process.argv[1])?73:74);
 }});
 `,
				target,
			],
			{ cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
		);
		expect(result.exitCode).toBe(73);
		expect(readFileSync(path, "utf8")).toBe(original);
		expect(statSync(path).ino).toBe(before.ino);
		expect(statSync(path).mode).toBe(before.mode);
		const dir = readdirSync(target).find((name) =>
			name.startsWith(".afol-bootstrap-transaction-"),
		);
		if (!dir) throw new Error("missing retained transaction");
		const untracked = Bun.spawnSync(
			["git", "ls-files", "--others", "--exclude-standard", "--", dir],
			{ cwd: target },
		);
		expect(untracked.exitCode).toBe(0);
		expect(untracked.stdout.toString()).toBe("");
		const record = JSON.parse(
			readFileSync(join(target, dir, "transaction.json"), "utf8"),
		);
		expect(record.state).toBe("active");
		expect(record.preimages).toContainEqual(
			expect.objectContaining({ path: ".gitignore" }),
		);
		expect(
			readFileSync(join(target, dir, "preimage", ".gitignore"), "utf8"),
		).toBe(original);
	} finally {
		rmSync(target, { recursive: true, force: true });
	}
});

test("bootstrap passes original ownership to atomic replacement", async () => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-meta-"));
	const path = join(root, ".gitignore");
	writeFileSync(path, "keep-me\n", { mode: 0o640 });
	const prior = statSync(path);
	const spy = spyOn(atomic, "atomicWriteBytes");
	try {
		expect(await runBootstrapCommand([root])).toBe(0);
		const options = spy.mock.calls.find(([target]) => target === path)?.[2];
		expect(options).toMatchObject({
			mode: prior.mode & 0o7777,
			uid: prior.uid,
			gid: prior.gid,
		});
		const after = statSync(path);
		expect([after.uid, after.gid, after.mode]).toEqual([
			prior.uid,
			prior.gid,
			prior.mode,
		]);
	} finally {
		spy.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});
test("a cross-device backup failure leaves the original intact with guidance", async () => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-mount-"));
	const path = join(root, ".gitignore");
	writeFileSync(path, "keep-me\n");
	const inode = statSync(path).ino;
	const link = fs.linkSync;
	const spy = spyOn(fs, "linkSync").mockImplementation((from, to) => {
		if (from === path)
			throw Object.assign(new Error("simulated EXDEV"), { code: "EXDEV" });
		link(from, to);
	});
	const log = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await runBootstrapCommand([root])).toBe(2);
		expect(statSync(path).ino).toBe(inode);
		expect(readFileSync(path, "utf8")).toBe("keep-me\n");
		expect(log.mock.calls.flat().join(" ")).toContain("same filesystem");
	} finally {
		spy.mockRestore();
		log.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("fresh bootstrap durably declares all creations once before writing", async () => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-plan-"));
	const writes = spyOn(atomic, "atomicWriteText");
	const bytes = atomic.atomicWriteBytes;
	let plan: string[] = [];
	const spy = spyOn(atomic, "atomicWriteBytes").mockImplementation(
		(path, data, opts) => {
			if (!plan.length) {
				const dir = readdirSync(root).find((n) =>
					n.startsWith(".afol-bootstrap-transaction-"),
				);
				const record = JSON.parse(
					readFileSync(join(root, dir ?? "", "transaction.json"), "utf8"),
				);
				plan = record.planned_creations ?? [];
			}
			bytes(path, data, opts);
		},
	);
	try {
		expect(await runBootstrapCommand([root])).toBe(0);
		const committed = writes.mock.calls.filter(([file]) =>
			file.endsWith("transaction.json"),
		);
		expect(committed.length).toBeLessThanOrEqual(3);
		const final = JSON.parse(committed.at(-1)?.[1] ?? "{}");
		expect(final.state).toBe("committed");
		expect(plan.length).toBeGreaterThan(10);
		expect([...plan].sort()).toEqual(final.created_paths.sort());
	} finally {
		spy.mockRestore();
		writes.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"fresh nested bootstrap syncs every newly created root ancestor",
	async () => {
		const base = mkdtempSync(join(tmpdir(), "bootstrap-root-sync-"));
		const target = join(base, "missing", "nested", "project");
		const durable = await import("../services/io/durable-sync");
		const original = durable.syncDirectoryDurablyIfSupported;
		const synced = new Set<string>();
		const spy = spyOn(
			durable,
			"syncDirectoryDurablyIfSupported",
		).mockImplementation((path, options) => {
			synced.add(path);
			original(path, options);
		});
		try {
			expect(await runBootstrapCommand([target])).toBe(0);
			expect(synced).toContain(join(base, "missing", "nested"));
			expect(synced).toContain(join(base, "missing"));
			expect(synced).toContain(base);
		} finally {
			spy.mockRestore();
			rmSync(base, { recursive: true, force: true });
		}
	},
);

test("a failed final directory sync rolls back the fresh scaffold before indexing", async () => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-sync-"));
	const durable = await import("../services/io/durable-sync");
	const original = durable.syncParentEntries;
	let injected = false;
	const spy = spyOn(durable, "syncParentEntries").mockImplementation(
		(target, paths) => {
			const entries = [...paths];
			if (
				!injected &&
				target === root &&
				entries.includes(join(root, ".afol/config.json"))
			) {
				injected = true;
				throw new Error("Injected directory sync failure");
			}
			original(target, entries);
		},
	);
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		writeFileSync(join(root, "untouched.txt"), "original");
		expect(await runBootstrapCommand([root])).toBe(2);
		expect(injected).toBe(true);
		expect(readdirSync(root)).toEqual(["untouched.txt"]);
		expect(readFileSync(join(root, "untouched.txt"), "utf8")).toBe("original");
	} finally {
		spy.mockRestore();
		errors.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});
