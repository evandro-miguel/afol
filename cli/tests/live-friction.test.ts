import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function mkRoot(name: string): string {
	return mkdtempSync(join(tmpdir(), `friction-${name}-`));
}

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

function fixtureProject(): { root: string; session: string } {
	const root = mkRoot("proj");
	writeFileSync(join(root, "index.ts"), "export const x = 1;\n");
	spawnSync("git", ["init", "-q", "."], { cwd: root });
	const init = runKernel(root, ["init"]);
	if (init.status !== 0) throw new Error(`init failed: ${init.stderr}`);
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"], {
		cwd: root,
	});
	spawnSync(
		"git",
		["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
		{
			cwd: root,
		},
	);
	const created = runKernel(root, [
		"n",
		"friction",
		"-t",
		"one task",
		"-F",
		"F-30",
		"-P",
		"friction-spec",
	]);
	const match = (created.stdout + created.stderr).match(/\b(\d{6}_\d{4}_\w+)/);
	if (!match) throw new Error(`no session in ${created.stdout}`);
	return { root, session: match[1] as string };
}

function startedFixture(): { root: string; session: string } {
	const fixture = fixtureProject();
	const started = runKernel(fixture.root, [
		"st",
		"T-01",
		"--session",
		fixture.session,
	]);
	if (started.status !== 0) throw new Error(`st failed: ${started.stderr}`);
	return fixture;
}

describe("L1 declared evidence recording", () => {
	test("json recording of passed declared evidence warns it cannot complete the task", () => {
		const { root, session } = startedFixture();
		try {
			const result = runKernel(root, [
				"evidence",
				"--session",
				session,
				"--task-id",
				"T-01",
				"--command",
				"manual review: looks right",
				"--result",
				"passed",
				"--json",
			]);
			expect(result.status).toBe(0);
			const parsed = JSON.parse(result.stdout);
			const warnings = parsed.data?.warnings ?? [];
			const note = warnings.find((w: string) => w.includes("declared"));
			expect(note).toBeDefined();
			expect(note).toContain(
				`afol done -S ${session} -T T-01 -x "manual review: looks right"`,
			);
			expect(note).toContain("does not complete");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("human recording output prints the same one-line warning", () => {
		const { root, session } = startedFixture();
		try {
			const result = runKernel(root, [
				"evidence",
				"--session",
				session,
				"--task-id",
				"T-01",
				"--command",
				"manual review: looks right",
				"--result",
				"passed",
			]);
			expect(result.status).toBe(0);
			const out = result.stdout + result.stderr;
			expect(out).toContain("declared");
			expect(out).toContain(
				`afol done -S ${session} -T T-01 -x "manual review: looks right"`,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("failed declared evidence does not warn about completion", () => {
		const { root, session } = startedFixture();
		try {
			const result = runKernel(root, [
				"evidence",
				"--session",
				session,
				"--task-id",
				"T-01",
				"--command",
				"manual review: broken",
				"--result",
				"failed",
				"--json",
			]);
			expect(result.status).toBe(0);
			const parsed = JSON.parse(result.stdout);
			const warnings = parsed.data?.warnings ?? [];
			expect(
				warnings.filter((w: string) => w.includes("does not complete")),
			).toHaveLength(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("L2 reverify failing check contract", () => {
	function closedFixture(): { root: string; session: string } {
		const { root, session } = startedFixture();
		const done = runKernel(root, [
			"d",
			"T-01",
			"--session",
			session,
			"-x",
			"bun -e 0",
		]);
		if (done.status !== 0)
			throw new Error(`done failed: ${done.stderr}${done.stdout}`);
		const closed = runKernel(root, ["c", "--session", session]);
		if (closed.status !== 0)
			throw new Error(`close failed: ${closed.stderr}${closed.stdout}`);
		return { root, session };
	}

	test("failing check: json exit_code agrees with the nonzero process exit", () => {
		const { root, session } = closedFixture();
		try {
			const result = runKernel(root, [
				"evidence",
				"reverify",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"exit 1",
				"--json",
			]);
			expect(result.status).toBe(1);
			const parsed = JSON.parse(result.stdout);
			expect(parsed.exit_code).toBe(1);
			expect(parsed.ok).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("failing check: observed exit code is in data", () => {
		const { root, session } = closedFixture();
		try {
			const result = runKernel(root, [
				"evidence",
				"reverify",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"exit 3",
				"--json",
			]);
			const parsed = JSON.parse(result.stdout);
			expect(parsed.data?.check_exit_code).toBe(3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("failing check: human output says the check failed with exit N", () => {
		const { root, session } = closedFixture();
		try {
			const result = runKernel(root, [
				"evidence",
				"reverify",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"exit 1",
			]);
			expect(result.status).toBe(1);
			expect(result.stdout + result.stderr).toContain(
				"check failed with exit 1",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("passing check keeps ok true and exit code 0", () => {
		const { root, session } = closedFixture();
		try {
			const result = runKernel(root, [
				"evidence",
				"reverify",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"bun -e 0",
				"--json",
			]);
			expect(result.status).toBe(0);
			const parsed = JSON.parse(result.stdout);
			expect(parsed.ok).toBe(true);
			expect(parsed.exit_code).toBe(0);
			expect(parsed.data?.check_exit_code).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("L3 one-step waiver hint on new", () => {
	test("new without spec names the one-step form for next time", () => {
		const root = mkRoot("l3");
		try {
			writeFileSync(join(root, "index.ts"), "export const x = 1;\n");
			spawnSync("git", ["init", "-q", "."], { cwd: root });
			const init = runKernel(root, ["init"]);
			if (init.status !== 0) throw new Error(`init failed: ${init.stderr}`);
			const created = runKernel(root, ["n", "plain-theme", "-t", "some task"]);
			expect(created.status).toBe(0);
			const out = created.stdout + created.stderr;
			expect(out).toContain("pending_spec missing");
			expect(out).toContain("afol n <theme> --no-spec-required --reason");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("st, d and c outputs keep the unchanged two-step hint", () => {
		const { root, session } = startedFixture();
		try {
			const done = runKernel(root, [
				"d",
				"T-01",
				"--session",
				session,
				"-x",
				"bun -e 0",
			]);
			const out = done.stdout + done.stderr;
			expect(out).not.toContain("afol n <theme>");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("D3 help evidence names the clean-worktree pathspec", () => {
	test("help evidence output explains excluding .afol", () => {
		const root = mkRoot("d3");
		try {
			const result = runKernel(root, ["help", "evidence"]);
			expect(result.status).toBe(0);
			const out = result.stdout + result.stderr;
			expect(out).toContain(":(exclude).afol");
			expect(out).toContain("clean worktree");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("the documented pathspec command actually works in a git repo", () => {
		const { root } = startedFixture();
		try {
			const check = spawnSync(
				"git",
				["status", "--porcelain", "--", ".", ":(exclude).afol"],
				{ cwd: root, encoding: "utf8" },
			);
			expect(check.status).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
