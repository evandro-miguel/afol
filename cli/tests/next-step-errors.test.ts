import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, AFOL_TEST: "1" },
	});
}

function out(r: ReturnType<typeof spawnSync>): string {
	return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

function makeProject(): string {
	const root = mkdtempSync(join(tmpdir(), "afol-nextstep-"));
	spawnSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "README.md"), "fixture\n", "utf8");
	spawnSync("git", ["add", "README.md"], { cwd: root });
	spawnSync(
		"git",
		["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
		{ cwd: root },
	);
	const init = runKernel(root, ["init"]);
	if (init.status !== 0) throw new Error(`init failed: ${out(init)}`);
	return root;
}

function makeSession(root: string, theme = "work"): string {
	const r = runKernel(root, [
		"new",
		theme,
		"-t",
		"T-01 first task",
		"--no-spec-required",
		"--reason",
		"test",
	]);
	const text = out(r);
	const match = text.match(/session created: (\S+)/);
	if (!match) throw new Error(`new failed: ${text}`);
	return match[1] ?? "";
}

describe("next-step errors", () => {
	test("done without --task-id auto-picks the only started task with explicit session and says which", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			const r = runKernel(root, [
				"done",
				"--session",
				sid,
				"-x",
				"test -f README.md",
			]);
			const text = out(r);
			expect(r.status).toBe(0);
			expect(text).toContain("T-01");
			expect(text).toMatch(/using task|task T-01/i);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("done without --task-id prints a pasteable line with real session and task ids when it cannot pick", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			// no task started: done cannot auto-pick, and the session here is
			// only visible through the global pointer (no --session passed).
			const r = runKernel(root, ["done", "-x", "test -f README.md"]);
			const text = out(r);
			expect(r.status).not.toBe(0);
			expect(text).toContain(sid);
			expect(text).toContain("T-01");
			expect(text).toContain("--session");
			expect(text).toContain("--task-id");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("evidence unknown flag names the closest valid flag", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			const r = runKernel(root, [
				"evidence",
				"--session",
				sid,
				"--task-id",
				"T-01",
				"--notes",
				"x",
			]);
			const text = out(r);
			expect(r.status).not.toBe(0);
			expect(text).toContain("--notes");
			// closest real evidence flag is --note
			expect(text).toMatch(/did you mean --note\?/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("new unknown flag names the closest valid flag or stays silent when none is close", () => {
		const root = makeProject();
		try {
			const r = runKernel(root, ["new", "x", "-t", "T-01 t", "--unbound"]);
			const text = out(r);
			expect(r.status).not.toBe(0);
			expect(text).toContain("--unbound");
			// nothing in `new` is close to --unbound: no suggestion printed
			expect(text).not.toContain("did you mean");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("new close misspelling suggests the real flag", () => {
		const root = makeProject();
		try {
			const r = runKernel(root, ["new", "x", "-t", "T-01 t", "--reasn", "why"]);
			const text = out(r);
			expect(text).toMatch(/did you mean --reason\?/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("missing task error lists open task ids with titles, up to 5", () => {
		const root = makeProject();
		try {
			const created = runKernel(root, [
				"new",
				"work",
				"-t",
				"T-01 alpha task",
				"-t",
				"T-02 beta task",
				"--no-spec-required",
				"--reason",
				"test",
			]);
			const sid = out(created).match(/session created: (\S+)/)?.[1] ?? "";
			const r = runKernel(root, ["done", "--session", sid, "-x", "true"]);
			const text = out(r);
			// nothing started, two open tasks: list them with their titles.
			expect(text).toContain("T-01");
			expect(text).toContain("alpha task");
			expect(text).toContain("T-02");
			expect(text).toContain("beta task");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("update apply without session prints how to bind, not just what is missing", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			// a missing managed file makes the apply a real write, so the
			// session requirement actually fires.
			const managed = join(root, "docs", "standards", "update-conflicts.md");
			if (existsSync(managed)) rmSync(managed);
			const r = runKernel(root, ["update", "apply", "--reason", "x"]);
			const text = out(r);
			expect(r.status).not.toBe(0);
			expect(text).toContain("--session");
			expect(text).toContain(sid);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("never auto-picks a task when the session came only from the global pointer", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			// drop the branch/worktree binding so only the shared global
			// active-session pointer can resolve this session.
			for (const candidate of [
				join(root, ".afol", "session-context.json"),
				join(root, ".afol", "wb", "session-context.json"),
				join(root, ".agents", "session-context.json"),
			]) {
				if (existsSync(candidate)) rmSync(candidate);
			}
			// exactly one started task exists, but the resolution is global-only:
			// auto-pick is forbidden there; the error must guide instead.
			const r = runKernel(root, ["done", "-x", "test -f README.md"]);
			const text = out(r);
			if (r.status === 0) {
				throw new Error(
					"done auto-picked a task from the global pointer session",
				);
			}
			expect(text).toContain(sid);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("shell quoting matches bash", () => {
	function bashParses(cmd: string): boolean {
		const probe = spawnSync("bash", ["-n", "-c", cmd], {
			encoding: "utf8",
		});
		return probe.status === 0;
	}

	test("close-reopen single-quote idiom agrees with bash -n", async () => {
		const { splitCommandLine } = await import("../core/command-line");
		const valid = `echo 'it'\\''s ok' > f`;
		expect(bashParses(valid)).toBe(true);
		expect(splitCommandLine(valid)).toEqual(["echo", "it's ok", ">", "f"]);
		const invalid = `echo "it'"'"'s ok" > f`;
		expect(bashParses(invalid)).toBe(false);
		expect(() => splitCommandLine(invalid)).toThrow(/[Uu]nclosed/);
	});
});
