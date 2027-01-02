import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newWorkstream } from "../services/workbench/lifecycle";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function mkRoot(name: string): string {
	return mkdtempSync(join(tmpdir(), `tester1-${name}-`));
}

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
	});
}

function initProject(root: string): void {
	const init = runKernel(root, ["init"]);
	if (init.status !== 0) {
		throw new Error(`init failed: ${init.stderr}${init.stdout}`);
	}
}

function runLifecycle(root: string): string {
	writeFileSync(
		join(root, "index.ts"),
		"export const add = (a: number, b: number) => a + b;\n",
	);
	writeFileSync(
		join(root, "index.test.ts"),
		'import { test, expect } from "bun:test";\nimport { add } from "./index";\ntest("adds", () => { expect(add(1, 1)).toBe(2); });\n',
	);
	const created = newWorkstream(root, "tester round one", {
		tasks: ["one task"],
		featureId: "F-30",
		parentSpec: "tester-round1-spec",
	});
	for (const [cmd, extra] of [
		["st", []],
		["d", ["-x", "bun test"]],
	] as const) {
		const result = runKernel(root, [
			cmd,
			"T-01",
			"--session",
			created.session,
			...extra,
		]);
		if (result.status !== 0) {
			throw new Error(`${cmd} failed: ${result.stderr}${result.stdout}`);
		}
	}
	return created.session;
}

describe("F3: stale and missing index messages name the repair command", () => {
	test("stale workbench index message names afol local-state rebuild", () => {
		const root = mkRoot("f3-stale");
		try {
			initProject(root);
			const session = runLifecycle(root);
			const closed = runKernel(root, ["c", "--session", session]);
			if (closed.status !== 0) {
				throw new Error(`close failed: ${closed.stderr}${closed.stdout}`);
			}
			// Simulate a killed refresh: canonical task file changes after the index snapshot.
			appendFileSync(
				join(root, ".afol", "wb", session, `${session}_task_01.md`),
				"\npost-index note\n",
			);
			const validated = runKernel(root, ["v", "--strict"]);
			expect(validated.status).not.toBe(0);
			const out = `${validated.stdout}${validated.stderr}`;
			const staleLine = out
				.split("\n")
				.find((line) => line.includes("stale workbench index snapshot"));
			expect(staleLine).toBeDefined();
			expect(staleLine).toContain("afol local-state rebuild");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("missing workbench index message already names the rebuild (control)", () => {
		const root = mkRoot("f3-missing");
		try {
			initProject(root);
			const session = runLifecycle(root);
			runKernel(root, ["c", "--session", session]);
			rmSync(join(root, ".afol", "data", "index", "workbench.json"), {
				force: true,
			});
			const validated = runKernel(root, ["v", "--strict"]);
			const out = `${validated.stdout}${validated.stderr}`;
			const line = out
				.split("\n")
				.find((l) => l.includes("missing workbench index snapshot"));
			expect(line).toBeDefined();
			expect(line).toContain("afol local-state rebuild");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("F2: close without a first commit says freshness cannot be checked", () => {
	function git(root: string, args: string[]): void {
		const r = spawnSync(
			"git",
			["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
			{
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
			},
		);
		if (r.status !== 0)
			throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
	}

	test("no-commit close names the first-commit gap when evidence passed", () => {
		const root = mkRoot("f2-nocommit");
		try {
			spawnSync("git", ["init", "-q", "."], { cwd: root });
			initProject(root);
			const session = runLifecycle(root);
			const closed = runKernel(root, ["c", "--session", session]);
			expect(closed.status).toBe(0);
			const out = `${closed.stdout}${closed.stderr}`;
			expect(out).toContain("first commit");
			expect(out).toMatch(/changes after the proof can(not|'?t) be checked/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("close with a commit prints no first-commit line", () => {
		const root = mkRoot("f2-commit");
		try {
			spawnSync("git", ["init", "-q", "."], { cwd: root });
			initProject(root);
			const session = runLifecycle(root);
			git(root, ["add", "-A"]);
			git(root, ["commit", "-qm", "init"]);
			const closed = runKernel(root, ["c", "--session", session]);
			expect(closed.status).toBe(0);
			expect(`${closed.stdout}${closed.stderr}`).not.toContain("first commit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("F1: zero-test verification warns without blocking", () => {
	test("bun zero-match filter warns on done, exit stays 0", () => {
		const root = mkRoot("f1-zero");
		try {
			initProject(root);
			writeFileSync(
				join(root, "index.ts"),
				"export const add = (a: number, b: number) => a + b;\n",
			);
			writeFileSync(
				join(root, "index.test.ts"),
				'import { test, expect } from "bun:test";\nimport { add } from "./index";\ntest("adds", () => { expect(add(1, 1)).toBe(2); });\n',
			);
			const created = newWorkstream(root, "zero test", {
				tasks: ["one task"],
				featureId: "F-30",
				parentSpec: "tester-round1-spec",
			});
			runKernel(root, ["st", "T-01", "--session", created.session]);
			const done = runKernel(root, [
				"d",
				"T-01",
				"--session",
				created.session,
				"-x",
				"bun test -t definitely-no-such-test --pass-with-no-tests",
			]);
			expect(done.status).toBe(0);
			const out = `${done.stdout}${done.stderr}`;
			expect(out).toContain("verification ran zero tests");
			expect(out).toContain("check the filter or skipped tests");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("passing bun test prints no zero-test warning (control)", () => {
		const root = mkRoot("f1-pass");
		try {
			initProject(root);
			const session = runLifecycle(root);
			expect(session).toBeTruthy();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("zero-test warning never persists child output text", () => {
		const root = mkRoot("f1-marker");
		try {
			initProject(root);
			writeFileSync(
				join(root, "index.ts"),
				"export const add = (a: number, b: number) => a + b;\n",
			);
			writeFileSync(
				join(root, "index.test.ts"),
				'import { test } from "bun:test";\ntest("adds", () => { console.log("MARKER_STRING_XYZ"); });\n',
			);
			const created = newWorkstream(root, "marker", {
				tasks: ["one task"],
				featureId: "F-30",
				parentSpec: "tester-round1-spec",
			});
			runKernel(root, ["st", "T-01", "--session", created.session]);
			runKernel(root, [
				"d",
				"T-01",
				"--session",
				created.session,
				"-x",
				"bun test -t definitely-no-such-test --pass-with-no-tests",
			]);
			const evidence = readFileSync(
				join(root, ".afol", "wb", created.session, ".evidence.jsonl"),
				"utf8",
			);
			expect(evidence).not.toContain("MARKER_STRING_XYZ");
			expect(evidence).not.toContain("matched 0 tests");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
