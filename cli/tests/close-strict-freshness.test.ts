import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const cliPath = join(repoRoot, "cli", "main.ts");

const CLOSE_STRICT_CASES = [
	"normal close",
	"close with a new untracked file",
	"close carrying open work into a continuation",
	"indexes missing before close",
	"refresh failure after durable close",
	"unrelated strict failure stays visible",
	"quick-task close",
] as const;

type CliResult = ReturnType<typeof spawnSync>;

type StrictResult = {
	status: number | null;
	checks: { id: string; ok: boolean; message: string }[];
	failingIds: string[];
};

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
	expect({
		args,
		status: result.status,
		stderr: result.stderr,
	}).toEqual({ args, status: 0, stderr: "" });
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

function strict(cwd: string): StrictResult {
	const result = runCli(cwd, ["validate", "project", "--strict", "--json"]);
	const payload = JSON.parse((result.stdout as string).trim()) as {
		report?: { checks?: { id: string; ok: boolean; message: string }[] };
	};
	const checks = payload.report?.checks ?? [];
	return {
		status: result.status,
		checks,
		failingIds: checks.filter((check) => !check.ok).map((check) => check.id),
	};
}

function writeGovernanceCatalog(root: string): void {
	mkdirSync(join(root, ".afol", "adm", "roadmap"), { recursive: true });
	mkdirSync(join(root, ".afol", "adm", "specs"), { recursive: true });
	writeFileSync(
		join(root, ".afol", "adm", "roadmap", "GENERAL-ROADMAP.md"),
		"# Roadmap\n\n### F-01 Carry\n\n- Status: active\n- Governing spec: .afol/adm/specs/spec-01.md\n",
	);
	writeFileSync(
		join(root, ".afol", "adm", "specs", "spec-01.md"),
		"---\ndoc_type: spec\nid: spec-01\nstatus: active\nroadmap_feature: F-01\n---\n\n# Spec\n",
	);
}

function initStrictProject(root: string, governed = false): void {
	runGit(root, ["init", "-q"]);
	runGit(root, ["config", "user.email", "close-fresh@example.invalid"]);
	runGit(root, ["config", "user.name", "close-fresh"]);
	writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
	expectCli(root, ["init"]);
	if (governed) writeGovernanceCatalog(root);
	expectCli(root, ["local-state", "rebuild", "--json"]);
	expect(strict(root).status).toBe(0);
	runGit(root, ["add", "-A"]);
	runGit(root, ["commit", "-qm", "init"]);
}

function ageFilesIndex(root: string): void {
	const path = join(root, ".afol", "data", "index", "files.json");
	const snapshot = JSON.parse(readFileSync(path, "utf8")) as {
		generated_at: string;
	};
	snapshot.generated_at = new Date(0).toISOString();
	writeFileSync(path, `${JSON.stringify(snapshot)}\n`);
}

function completeOneTask(root: string, governed = false): void {
	expectCli(
		root,
		governed
			? [
					"n",
					"close-fresh",
					"-F",
					"F-01",
					"-P",
					"spec-01",
					"-t",
					"first",
					"-t",
					"second",
				]
			: [
					"n",
					"close-fresh",
					"-t",
					"first",
					"--no-spec-required",
					"--reason",
					"synthetic",
				],
	);
	expectCli(root, ["st", "T-01"]);
	writeFileSync(join(root, "app.ts"), "export const value = 2;\n");
	expectCli(root, ["d", "T-01", "-x", "test -f app.ts"]);
	ageFilesIndex(root);
}

function closeAndValidate(root: string, closeArgs: string[] = []) {
	const close = expectCli(root, ["c", ...closeArgs, "--json"]);
	return { close, strict: strict(root) };
}

describe("close strict freshness frozen cases", () => {
	test("case table covers every required close scenario", () => {
		expect(CLOSE_STRICT_CASES).toEqual([
			"normal close",
			"close with a new untracked file",
			"close carrying open work into a continuation",
			"indexes missing before close",
			"refresh failure after durable close",
			"unrelated strict failure stays visible",
			"quick-task close",
		]);
	});

	test("normal close leaves strict validation passing without extra commands", () => {
		const root = mkdtempSync(join(tmpdir(), "close-strict-normal-"));
		try {
			initStrictProject(root);
			completeOneTask(root);
			const result = closeAndValidate(root);
			expect({
				status: result.strict.status,
				failingIds: result.strict.failingIds,
			}).toEqual({ status: 0, failingIds: [] });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("close with a new untracked file leaves strict validation passing", () => {
		const root = mkdtempSync(join(tmpdir(), "close-strict-untracked-"));
		try {
			initStrictProject(root);
			completeOneTask(root);
			writeFileSync(join(root, "untracked-note.txt"), "synthetic\n");
			const result = closeAndValidate(root);
			expect({
				status: result.strict.status,
				failingIds: result.strict.failingIds,
			}).toEqual({ status: 0, failingIds: [] });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("carry-open close leaves strict validation passing", () => {
		const root = mkdtempSync(join(tmpdir(), "close-strict-carry-"));
		try {
			initStrictProject(root, true);
			completeOneTask(root, true);
			const result = closeAndValidate(root, [
				"--carry-open",
				"--reason",
				"continue synthetic work",
			]);
			expect({
				status: result.strict.status,
				failingIds: result.strict.failingIds,
			}).toEqual({ status: 0, failingIds: [] });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("indexes missing before close are not created as a side effect", () => {
		const root = mkdtempSync(join(tmpdir(), "close-strict-missing-index-"));
		try {
			initStrictProject(root);
			completeOneTask(root);
			const names = [
				"workbench.json",
				"rules.json",
				"skills.json",
				"specs.json",
				"files.json",
			];
			for (const name of names) {
				unlinkSync(join(root, ".afol", "data", "index", name));
			}
			expectCli(root, ["c", "--json"]);
			for (const name of names) {
				expect(existsSync(join(root, ".afol", "data", "index", name))).toBe(
					false,
				);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refresh failure keeps close successful and names the repair command once", () => {
		const root = mkdtempSync(join(tmpdir(), "close-strict-refresh-fail-"));
		const indexDir = join(root, ".afol", "data", "index");
		try {
			initStrictProject(root);
			completeOneTask(root);
			chmodSync(indexDir, 0o500);
			const close = expectCli(root, ["c", "--json"]);
			chmodSync(indexDir, 0o755);
			const payload = JSON.parse((close.stdout as string).trim()) as {
				data?: { status?: string };
				warnings?: string[];
			};
			expect(payload.data?.status).toBe("closed");
			expect(payload.warnings?.length).toBe(1);
			expect(payload.warnings?.[0]).toContain("local-state refresh failed");
			expect(payload.warnings?.[0]).toContain("run afol local-state rebuild");
		} finally {
			try {
				chmodSync(indexDir, 0o755);
			} catch {
				// The temporary root may already be gone after an early failure.
			}
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("invalid index content is not hidden by close", () => {
		const root = mkdtempSync(join(tmpdir(), "close-strict-invalid-index-"));
		try {
			initStrictProject(root);
			completeOneTask(root);
			writeFileSync(
				join(root, ".afol", "data", "index", "files.json"),
				"not-json\n",
			);
			const before = strict(root);
			expect(before.status).toBe(1);
			expect(before.failingIds).toContain("files_local_state_index");
			expectCli(root, ["c", "--json"]);
			const after = strict(root);
			expect(after.status).toBe(1);
			expect(after.failingIds).toContain("files_local_state_index");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("unrelated strict failure remains visible with the same check id", () => {
		const root = mkdtempSync(join(tmpdir(), "close-strict-unrelated-"));
		try {
			initStrictProject(root);
			completeOneTask(root);
			mkdirSync(join(root, "src", "project-template"), { recursive: true });
			writeFileSync(
				join(root, "src", "project-template", "CLAUDE.md"),
				"synthetic forbidden fixture\n",
			);
			const before = strict(root);
			expect(before.status).toBe(1);
			expect(before.failingIds).toContain("template_forbidden");
			expectCli(root, ["c", "--json"]);
			const after = strict(root);
			expect(after.status).toBe(1);
			expect(after.failingIds).toContain("template_forbidden");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("quick-task close leaves strict validation passing", () => {
		const root = mkdtempSync(join(tmpdir(), "close-strict-qt-"));
		try {
			initStrictProject(root);
			writeFileSync(join(root, "app.ts"), "export const value = 2;\n");
			ageFilesIndex(root);
			expectCli(root, [
				"qt",
				"close-fresh-qt",
				"-t",
				"quick synthetic",
				"-c",
				"test -f app.ts",
				"--no-spec-required",
				"--reason",
				"synthetic",
			]);
			const result = strict(root);
			expect({ status: result.status, failingIds: result.failingIds }).toEqual({
				status: 0,
				failingIds: [],
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
