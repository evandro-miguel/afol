import { expect, test } from "bun:test";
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

test("an exit after bootstrap backup leaves the original path and an identifiable preimage", () => {
	const target = mkdtempSync(join(tmpdir(), "bootstrap-interrupt-"));
	try {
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
