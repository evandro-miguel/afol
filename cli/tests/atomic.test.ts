import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteBytes, atomicWriteText } from "../services/io/atomic";

test("atomicWriteText supports targets beneath long directory paths", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-atomic-"));
	const deepDirectory = join(
		root,
		...Array.from(
			{ length: 10 },
			(_, index) => `segment-${index.toString().padStart(2, "0")}-abcdefghijkl`,
		),
	);
	const target = join(deepDirectory, "plan.md");

	try {
		atomicWriteText(target, "status: closed\n");
		expect(readFileSync(target, "utf8")).toBe("status: closed\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"atomic replacement preserves requested modes for text and raw bytes",
	() => {
		const root = mkdtempSync(join(tmpdir(), "afol-atomic-mode-"));
		const target = join(root, "target");
		try {
			atomicWriteText(target, "first", { mode: 0o600 });
			expect(statSync(target).mode & 0o777).toBe(0o600);
			const bytes = new Uint8Array([0, 0xff, 0x0d, 0x0a]);
			atomicWriteBytes(target, bytes, { mode: 0o640 });
			expect(statSync(target).mode & 0o777).toBe(0o640);
			expect(readFileSync(target)).toEqual(Buffer.from(bytes));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a refused owner copy preserves the prior journal and removes the temp file",
	() => {
		const root = mkdtempSync(join(tmpdir(), "journal-owner-"));
		const path = join(root, "mutations.jsonl");
		try {
			atomicWriteText(path, "original\n");
			const before = statSync(path);
			const spy = spyOn(fs, "chownSync").mockImplementation(() => {
				throw Object.assign(new Error("simulated owner refusal"), {
					code: "EPERM",
				});
			});
			try {
				expect(() =>
					atomicWriteBytes(path, Buffer.from("changed\n"), {
						uid: before.uid,
						gid: before.gid,
						mode: before.mode,
					}),
				).toThrow("Cannot preserve ownership");
				expect(statSync(path).ino).toBe(before.ino);
				expect(readFileSync(path, "utf8")).toBe("original\n");
				expect(fs.readdirSync(root)).toEqual(["mutations.jsonl"]);
			} finally {
				spy.mockRestore();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);
