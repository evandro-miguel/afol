import { describe, expect, test } from "bun:test";
import { classifyEvidenceStrength } from "../services/workbench/verify";

describe("B1 read/list/print commands are existence-only or environment", () => {
	const EXISTENCE = [
		"head proof.txt",
		"tail proof.txt",
		"less proof.txt",
		"more proof.txt",
		"nl proof.txt",
		"od -c proof.txt",
		"xxd proof.txt",
		"file proof.txt",
		"find . -maxdepth 1 -type f",
		"tree src",
		"du -sh src",
		"sort proof.txt",
		"uniq proof.txt",
		"cut -d, -f1 proof.txt",
		"sha1sum proof.txt",
		"sha256sum proof.txt",
		"md5sum proof.txt",
		"cksum proof.txt",
		"git status --short",
		"git log --oneline",
		"git show HEAD",
		"git branch",
		"git rev-parse HEAD",
		"git remote -v",
		"git ls-files",
	];
	for (const command of EXISTENCE) {
		test(`existence_only: ${command}`, () => {
			expect(classifyEvidenceStrength([command])).toBe("existence_only");
		});
	}
	test("printf PASS is environment-only", () => {
		expect(classifyEvidenceStrength(["printf PASS"])).toBe("environment_probe");
	});
});

describe("B1 NOT-weak commands stay unclassified", () => {
	const STRONG = [
		"git diff --check",
		"git diff --exit-code",
		"git diff --quiet",
		"sha256sum -c checksums.txt",
		"find . -name x -exec rm {} ;",
		"cmp a b",
		"diff a b",
		"grep -q PASS out.txt",
		"rg pattern",
		"jq -e .x out.json",
	];
	for (const command of STRONG) {
		test(`unclassified: ${command}`, () => {
			expect(classifyEvidenceStrength([command])).toBe("unclassified");
		});
	}
});

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(
	cwd: string,
	args: string[],
): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
	});
	return {
		status: result.status,
		stdout: String(result.stdout),
		stderr: String(result.stderr),
	};
}

describe("B3 evidence next step pastes back", () => {
	test("the printed next command with the real command pasted as is exits 0", () => {
		const root = mkdtempSync(join(tmpdir(), "b3-"));
		writeFileSync(join(root, "app.ts"), "export {};\n");
		runKernel(root, ["init"]);
		const created = runKernel(root, [
			"n",
			"b3",
			"-t",
			"t",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const session = (created.stdout + created.stderr).match(
			/\b(\d{6}_\d{4}_\w+)/,
		)?.[1] as string;
		runKernel(root, ["st", "T-01", "--session", session]);
		const ev = runKernel(root, [
			"evidence",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--command",
			"test -f app.ts",
			"--result",
			"passed",
		]);
		expect(ev.status).toBe(0);
		const out = ev.stdout + ev.stderr;
		// the hint must carry the real command, not the bare placeholder
		expect(out).toContain('-x "test -f app.ts"');
		// paste proof: run exactly what the hint names
		const done = runKernel(root, [
			"d",
			"T-01",
			"--session",
			session,
			"-x",
			"test -f app.ts",
		]);
		expect(done.status).toBe(0);
	});

	test("placeholder form says it must be replaced", () => {
		const root = mkdtempSync(join(tmpdir(), "b3p-"));
		writeFileSync(join(root, "app.ts"), "export {};\n");
		runKernel(root, ["init"]);
		const created = runKernel(root, [
			"n",
			"b3p",
			"-t",
			"t",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const session = (created.stdout + created.stderr).match(
			/\b(\d{6}_\d{4}_\w+)/,
		)?.[1] as string;
		runKernel(root, ["st", "T-01", "--session", session]);
		// declared evidence with a sentence, not a command: placeholder stays
		// but must say it needs replacement
		const ev = runKernel(root, [
			"evidence",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--command",
			"",
			"--result",
			"passed",
		]);
		const out = ev.stdout + ev.stderr;
		if (out.includes("<cmd>")) {
			expect(out).toMatch(/replace <cmd>/i);
		}
	});
});

describe("B4 second update check does not cry changes", () => {
	test("update check after a successful apply says nothing will change", () => {
		const root = mkdtempSync(join(tmpdir(), "b4-"));
		writeFileSync(join(root, "app.ts"), "export {};\n");
		runKernel(root, ["init"]);
		const created = runKernel(root, [
			"n",
			"b4",
			"-t",
			"upgrade",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const session = (created.stdout + created.stderr).match(
			/\b(\d{6}_\d{4}_\w+)/,
		)?.[1] as string;
		runKernel(root, ["st", "T-01", "--session", session]);
		const applied = runKernel(root, [
			"update",
			"apply",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--reason",
			"test",
		]);
		expect(applied.status).toBe(0);
		const check = runKernel(root, ["update", "check"]);
		const firstLine = (check.stdout + check.stderr).trim().split("\n")[0] ?? "";
		expect(firstLine).not.toContain("changes available");
	});
});
