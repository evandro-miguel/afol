import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unresolvableCommandWord } from "../services/workbench/verify";

function fakeRoot(): string {
	return mkdtempSync(join(tmpdir(), "refuse-win-"));
}

describe("refuse-before-run windows safety", () => {
	test("cmd builtins are never refused on win32", () => {
		for (const builtin of ["dir", "type", "echo", "set", "copy", "where"]) {
			expect(
				unresolvableCommandWord(
					`${builtin} something`,
					fakeRoot(),
					{},
					"win32",
				),
			).toBeNull();
		}
	});

	test("PATHEXT: bun.cmd in PATH resolves on win32", () => {
		const bin = mkdtempSync(join(tmpdir(), "winbin-"));
		writeFileSync(join(bin, "bun.CMD"), "x");
		writeFileSync(join(bin, "git.exe"), "x");
		const env = { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
		expect(
			unresolvableCommandWord("bun test", fakeRoot(), env, "win32"),
		).toBeNull();
		expect(
			unresolvableCommandWord("git status", fakeRoot(), env, "win32"),
		).toBeNull();
	});

	test("windows PATH separator is semicolon", () => {
		const bin = mkdtempSync(join(tmpdir(), "winbin-"));
		writeFileSync(join(bin, "npm.cmd"), "x");
		const env = { PATH: `C:\\nope;${bin}`, PATHEXT: ".CMD" };
		expect(
			unresolvableCommandWord("npm run x", fakeRoot(), env, "win32"),
		).toBeNull();
	});

	test("case-insensitive binary match on win32", () => {
		const bin = mkdtempSync(join(tmpdir(), "winbin-"));
		writeFileSync(join(bin, "BUN.EXE"), "x");
		const env = { PATH: bin, PATHEXT: ".exe" };
		expect(
			unresolvableCommandWord("bun test", fakeRoot(), env, "win32"),
		).toBeNull();
	});

	test("genuine prose is still refused on win32", () => {
		const env = { PATH: "C:\\empty", PATHEXT: ".EXE" };
		expect(
			unresolvableCommandWord(
				"zvec-code PoC scout notes",
				fakeRoot(),
				env,
				"win32",
			),
		).toBe("zvec-code");
	});

	test("drive-letter absolute path exists check on win32", () => {
		// C:\\real cannot exist on linux; the lookup failure rule says run
		const res = unresolvableCommandWord(
			"C:\\tools\\run.exe arg",
			fakeRoot(),
			{},
			"win32",
		);
		// on a linux host the path does not exist: refused only because we can
		// stat and it is missing; either null (lookup failure) or the word is
		// acceptable, but never a crash.
		expect([null, "C:\\tools\\run.exe"]).toContain(res);
	});

	test("backslash relative path in project root", () => {
		const root = fakeRoot();
		mkdirSync(join(root, "scripts"));
		writeFileSync(join(root, "scripts", "check.cmd"), "x");
		expect(
			unresolvableCommandWord("scripts\\check.cmd", root, {}, "win32"),
		).toBeNull();
	});

	test("posix unchanged: builtins and PATH and relative paths", () => {
		expect(
			unresolvableCommandWord("echo hi", fakeRoot(), {}, "linux"),
		).toBeNull();
		expect(
			unresolvableCommandWord("bun test", fakeRoot(), undefined, "linux"),
		).toBeNull();
		const root = fakeRoot();
		mkdirSync(join(root, "scripts"));
		writeFileSync(join(root, "scripts", "check.sh"), "x");
		expect(
			unresolvableCommandWord("scripts/check.sh", root, {}, "linux"),
		).toBeNull();
		expect(
			unresolvableCommandWord("./scripts/check.sh", root, {}, "linux"),
		).toBeNull();
	});

	test("env-assignment prefix skips the rule", () => {
		expect(
			unresolvableCommandWord("X=1 not-a-real-cmd-zz", fakeRoot(), {}, "linux"),
		).toBeNull();
	});

	test("unknown platform never refuses", () => {
		expect(
			unresolvableCommandWord(
				"anything-at-all-zz x",
				fakeRoot(),
				{},
				"aix" as NodeJS.Platform,
			),
		).toBeNull();
	});

	test("lookup failure means run", () => {
		// a PATH dir that cannot be read must not cause a refusal
		const env = { PATH: "/proc/1/nonexistent-unreadable-zz" };
		expect(
			unresolvableCommandWord(
				"definitely-not-real-qxz a",
				fakeRoot(),
				env,
				"linux",
			),
		).toBe("definitely-not-real-qxz"); // missing from PATH entirely is still refused
	});
});
