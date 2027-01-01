import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const cliPath = join(repoRoot, "cli", "main.ts");

type CliResult = ReturnType<typeof spawnSync>;

function runCli(cwd: string, args: string[]): CliResult {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key === "CI" || key.startsWith("AFOL_") || key.startsWith("GIT_")) {
			delete env[key];
		}
	}
	return spawnSync(process.execPath, [cliPath, ...args], {
		cwd,
		encoding: "utf8",
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function runGit(cwd: string, args: string[]): void {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	expect({ args, status: result.status, stderr: result.stderr }).toEqual({
		args,
		status: 0,
		stderr: "",
	});
}

function expectCli(cwd: string, args: string[], status = 0): CliResult {
	const result = runCli(cwd, args);
	expect({
		args,
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	}).toMatchObject({ args, status });
	return result;
}

function initProject(root: string, git = true): void {
	if (git) {
		runGit(root, ["init", "-q"]);
		runGit(root, ["config", "user.email", "freshness@example.invalid"]);
		runGit(root, ["config", "user.name", "freshness"]);
	}
	writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
	expectCli(root, ["init"]);
	if (git) {
		writeFileSync(join(root, ".gitignore"), "ignored.log\n");
		runGit(root, ["add", "-A"]);
		runGit(root, ["commit", "-qm", "init"]);
	}
}

function sessionId(root: string): string {
	const ids = readdirSync(join(root, ".afol", "wb"), {
		withFileTypes: true,
	})
		.filter(
			(entry) =>
				entry.isDirectory() && !["_archive", ".locks"].includes(entry.name),
		)
		.map((entry) => entry.name);
	expect(ids.length).toBe(1);
	return ids[0] as string;
}

function startSession(root: string, tasks = ["first"]): void {
	expectCli(root, [
		"n",
		"freshness",
		...tasks.flatMap((task) => ["-t", task]),
		"--no-spec-required",
		"--reason",
		"synthetic",
	]);
}

function prove(root: string, task = "T-01"): string {
	if (
		!readdirSync(join(root, ".afol", "wb"), { withFileTypes: true }).some(
			(entry) =>
				entry.isDirectory() && !["_archive", ".locks"].includes(entry.name),
		)
	) {
		startSession(root);
	}
	expectCli(root, ["st", task]);
	expectCli(root, ["d", task, "-x", "test -f app.ts"]);
	return sessionId(root);
}

function commitAll(root: string, message: string): void {
	runGit(root, ["add", "-A"]);
	runGit(root, ["commit", "-qm", message]);
}

type CloseResult = {
	payload: {
		data?: {
			report?: { path?: string | null };
			evidence_freshness?: string;
			evidence_freshness_reason?: string;
		};
		warnings?: string[];
	};
	report: string;
	warnings: string[];
};

function close(root: string): CloseResult {
	const result = expectCli(root, ["c", "--json"]);
	const payload = JSON.parse(
		(result.stdout as string).trim(),
	) as CloseResult["payload"];
	const reportPath = payload.data?.report?.path;
	const report = reportPath ? readFileSync(join(root, reportPath), "utf8") : "";
	return { payload, report, warnings: payload.warnings ?? [] };
}

function expectStale(root: string, task = "T-01", path?: string): CloseResult {
	const result = close(root);
	expect(result.payload.data?.evidence_freshness).toBe("stale");
	const warning = result.warnings.find((line) =>
		line.includes(`evidence stale: task=${task}`),
	);
	expect(warning).toBeDefined();
	expect(warning?.length ?? 999).toBeLessThanOrEqual(240);
	expect(warning).toContain("afol evidence reverify -S ");
	expect(warning).toContain(`-T ${task} -x "<your check>"`);
	if (path) expect(warning).toContain(path);
	expect(result.report).toContain(`evidence stale: task=${task}`);
	return result;
}

function expectQuiet(
	root: string,
	freshness: "fresh" | "unknown",
): CloseResult {
	const result = close(root);
	expect(result.payload.data?.evidence_freshness).toBe(freshness);
	expect(
		result.warnings.filter((line) => line.includes("evidence stale:")),
	).toEqual([]);
	return result;
}

function withProject(fn: (root: string) => void, git = true): void {
	const root = mkdtempSync(join(tmpdir(), "close-evidence-freshness-"));
	try {
		if (git) initProject(root);
		else initProject(root, false);
		fn(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("close evidence freshness frozen cases", () => {
	test("stale: edited and not committed", () => {
		withProject((root) => {
			prove(root);
			writeFileSync(join(root, "app.ts"), "export const value = 3;\n");
			expectStale(root, "T-01", "app.ts");
		});
	});

	test("stale: edited and committed", () => {
		withProject((root) => {
			prove(root);
			writeFileSync(join(root, "app.ts"), "export const value = 3;\n");
			commitAll(root, "after proof");
			expectStale(root, "T-01", "app.ts");
		});
	});

	test("stale: new untracked source file", () => {
		withProject((root) => {
			prove(root);
			writeFileSync(
				join(root, "new-source.ts"),
				"export const added = true;\n",
			);
			expectStale(root, "T-01", "new-source.ts");
		});
	});

	test("stale: deleted file", () => {
		withProject((root) => {
			prove(root);
			rmSync(join(root, "app.ts"));
			expectStale(root, "T-01", "app.ts");
		});
	});

	test("stale: renamed file", () => {
		withProject((root) => {
			prove(root);
			runGit(root, ["mv", "app.ts", "renamed.ts"]);
			expectStale(root, "T-01", "app.ts");
		});
	});

	test("stale: symlink target changed", () => {
		withProject((root) => {
			writeFileSync(join(root, "one.txt"), "one\n");
			writeFileSync(join(root, "two.txt"), "two\n");
			symlinkSync("one.txt", join(root, "link.ts"));
			commitAll(root, "add symlink");
			prove(root);
			rmSync(join(root, "link.ts"));
			symlinkSync("two.txt", join(root, "link.ts"));
			expectStale(root, "T-01", "link.ts");
		});
	});

	test("stale: merge brings in other code", () => {
		withProject((root) => {
			prove(root);
			const branch = (
				spawnSync("git", ["branch", "--show-current"], {
					cwd: root,
					encoding: "utf8",
				}).stdout as string
			).trim();
			runGit(root, ["checkout", "-qb", "side-proof"]);
			writeFileSync(join(root, "merged.ts"), "export const merged = true;\n");
			commitAll(root, "side code");
			runGit(root, ["checkout", "-q", branch]);
			runGit(root, ["merge", "--no-ff", "-q", "side-proof"]);
			expectStale(root, "T-01", "merged.ts");
		});
	});

	test("stale: path with spaces and accents", () => {
		withProject((root) => {
			mkdirSync(join(root, "dir with space"), { recursive: true });
			const path = join("dir with space", "café.ts");
			writeFileSync(join(root, path), "export const accent = 1;\n");
			commitAll(root, "accent path");
			prove(root);
			writeFileSync(join(root, path), "export const accent = 2;\n");
			expectStale(root, "T-01", "café.ts");
		});
	});

	test("stale: newline in path stays one warning line", () => {
		withProject((root) => {
			prove(root);
			writeFileSync(join(root, "line\nbreak.ts"), "export const br = 1;\n");
			const result = expectStale(root, "T-01", "line?break.ts");
			expect(result.warnings.every((line) => !line.includes("\n"))).toBe(true);
		});
	});

	test("stale: two tasks where only the first is stale", () => {
		withProject((root) => {
			startSession(root, ["first", "second"]);
			expectCli(root, ["st", "T-01"]);
			expectCli(root, ["d", "T-01", "-x", "test -f app.ts"]);
			writeFileSync(join(root, "app.ts"), "export const value = 3;\n");
			expectCli(root, ["st", "T-02"]);
			expectCli(root, ["d", "T-02", "-x", "test -f app.ts"]);
			const result = expectStale(root, "T-01", "app.ts");
			expect(
				result.warnings.some((line) =>
					line.includes("evidence stale: task=T-02"),
				),
			).toBe(false);
		});
	});

	test("stale: synthetic closed-session reverify sequence", () => {
		withProject((root) => {
			const session = prove(root);
			writeFileSync(join(root, "app.ts"), "export const value = 3;\n");
			commitAll(root, "synthetic projection hardening");
			const early = runCli(root, [
				"evidence",
				"reverify",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"test -f app.ts",
			]);
			expect(early.status).toBe(2);
			const closed = expectStale(root, "T-01", "app.ts");
			expect(closed.warnings.join("\n")).toContain(session);
			expectCli(root, [
				"evidence",
				"reverify",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"test -f app.ts",
			]);
		});
	});

	test("not stale: same content committed", () => {
		withProject((root) => {
			writeFileSync(join(root, "app.ts"), "export const value = 2;\n");
			prove(root);
			commitAll(root, "same bytes as proof");
			expectQuiet(root, "fresh");
		});
	});

	test("not stale: edited and reverted", () => {
		withProject((root) => {
			writeFileSync(join(root, "app.ts"), "export const value = 2;\n");
			prove(root);
			writeFileSync(join(root, "app.ts"), "export const value = 3;\n");
			writeFileSync(join(root, "app.ts"), "export const value = 2;\n");
			expectQuiet(root, "fresh");
		});
	});

	test("not stale: only .afol changed", () => {
		withProject((root) => {
			prove(root);
			writeFileSync(join(root, ".afol", "manual-note.txt"), "synthetic\n");
			expectQuiet(root, "fresh");
		});
	});

	test("not stale: only a markdown file changed", () => {
		withProject((root) => {
			prove(root);
			writeFileSync(join(root, "NOTES.md"), "synthetic\n");
			expectQuiet(root, "fresh");
		});
	});

	test("not stale: only an ignored file changed", () => {
		withProject((root) => {
			prove(root);
			writeFileSync(join(root, "ignored.log"), "synthetic\n");
			expectQuiet(root, "fresh");
		});
	});

	test("not stale: amended commit with the same content", () => {
		withProject((root) => {
			writeFileSync(join(root, "app.ts"), "export const value = 2;\n");
			prove(root);
			runGit(root, ["add", "app.ts"]);
			runGit(root, ["commit", "-q", "--amend", "--no-edit"]);
			expectQuiet(root, "fresh");
		});
	});

	test("unknown: no git", () => {
		withProject((root) => {
			prove(root);
			const result = expectQuiet(root, "unknown");
			expect(result.payload.data?.evidence_freshness_reason).toContain(
				"worktree",
			);
		}, false);
	});

	test("unknown: old record without worktree", () => {
		withProject((root) => {
			prove(root);
			const session = sessionId(root);
			const evidencePath = join(
				root,
				".afol",
				"wb",
				session,
				".evidence.jsonl",
			);
			const entries = readFileSync(evidencePath, "utf8")
				.trim()
				.split("\n")
				.map((line) => {
					const entry = JSON.parse(line) as Record<string, unknown>;
					delete entry.worktree;
					return JSON.stringify(entry);
				});
			writeFileSync(evidencePath, `${entries.join("\n")}\n`);
			const result = expectQuiet(root, "unknown");
			expect(result.payload.data?.evidence_freshness_reason).toContain(
				"worktree",
			);
		});
	});

	test("unknown: unreachable head", () => {
		withProject((root) => {
			prove(root);
			writeFileSync(
				join(root, "replacement.ts"),
				"export const replacement = 1;\n",
			);
			runGit(root, ["add", "replacement.ts"]);
			runGit(root, ["commit", "-q", "--amend", "--no-edit"]);
			runGit(root, ["reflog", "expire", "--expire=now", "--all"]);
			runGit(root, ["gc", "--prune=now", "-q"]);
			const result = expectQuiet(root, "unknown");
			expect(result.payload.data?.evidence_freshness_reason).toContain("head");
		});
	});
});
