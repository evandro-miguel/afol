import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");
const cliPath = join(repoRoot, "cli", "main.ts");
const oldTemplateCommit = "5249365db86df6d40286a2978511f5c869679d3c";

const retiredPaths = [
	".afol/adm/decisions/README.md",
	".afol/adm/ux/README.md",
	".afol/library/GRAPH.md",
	".afol/library/INDEX.md",
	".afol/library/TAGS.md",
	"docs/lessons/README.md",
	"docs/lessons/entries/README.md",
	"docs/standards/maintenance-cadence.md",
	"docs/templates/adr.md",
	"docs/templates/blocks.md",
	"docs/templates/brainstorm.md",
	"docs/templates/explorer-check.md",
	"docs/templates/log.md",
	"docs/templates/pattern.md",
	"docs/templates/plan.md",
	"docs/templates/postmortem.md",
	"docs/templates/report.md",
	"docs/templates/research.md",
	"docs/templates/retrospective.md",
	"docs/templates/roadmap.md",
	"docs/templates/spec-child.md",
	"docs/templates/spec-lite.md",
	"docs/templates/spec-test.md",
	"docs/templates/spec.md",
	"docs/templates/structure.md",
	"docs/templates/task.md",
] as const;

type CliResult = ReturnType<typeof spawnSync>;

function runCli(cwd: string, args: string[]): CliResult {
	const env: NodeJS.ProcessEnv = { ...process.env, AFOL_TEST: "1" };
	for (const key of Object.keys(env)) {
		if (key === "CI" || key.startsWith("GIT_")) delete env[key];
	}
	return spawnSync(process.execPath, [cliPath, ...args], {
		cwd,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function expectCli(cwd: string, args: string[], status = 0): CliResult {
	const result = runCli(cwd, args);
	expect({
		args,
		status: result.status,
		stdout: String(result.stdout),
		stderr: String(result.stderr),
	}).toMatchObject({ args, status });
	return result;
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

function initProject(root: string, cli = cliPath): void {
	runGit(root, ["init", "-q"]);
	runGit(root, ["config", "user.email", "trim@example.invalid"]);
	runGit(root, ["config", "user.name", "trim"]);
	const env: NodeJS.ProcessEnv = { ...process.env, AFOL_TEST: "1" };
	const result = spawnSync(process.execPath, [cli, "init"], {
		cwd: root,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	expect({
		status: result.status,
		stdout: String(result.stdout),
		stderr: String(result.stderr),
	}).toMatchObject({ status: 0 });
}

function withProject(fn: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "scaffold-trim-"));
	try {
		initProject(root);
		fn(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function exportOldCli(root: string): string {
	mkdirSync(root, { recursive: true });
	const archive = join(root, "old.tar");
	const archiveResult = spawnSync(
		"git",
		["archive", "-o", archive, oldTemplateCommit],
		{ cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
	);
	expect(archiveResult.status).toBe(0);
	const extractResult = spawnSync("tar", ["-xf", archive, "-C", root], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	expect(extractResult.status).toBe(0);
	rmSync(archive, { force: true });
	return join(root, "cli", "main.ts");
}

function withLegacyProject(fn: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "scaffold-trim-legacy-"));
	const oldRoot = mkdtempSync(join(tmpdir(), "scaffold-trim-oldcli-"));
	try {
		initProject(root, exportOldCli(oldRoot));
		fn(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(oldRoot, { recursive: true, force: true });
	}
}

function sha256(value: Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function retiredHashes(root: string): Record<string, string> {
	return Object.fromEntries(
		retiredPaths.map((path) => [path, sha256(readFileSync(join(root, path)))]),
	);
}

function updateApply(root: string): {
	operations: { kind: string; path: string }[];
} {
	const result = expectCli(root, [
		"update",
		"apply",
		"--allow-unbound-context",
		"--reason",
		"synthetic trim regression",
		"--json",
		"--verbose",
	]);
	return JSON.parse(String(result.stdout).trim()).data;
}

function expectStrict(root: string): void {
	const result = expectCli(root, ["v", "--strict", "--json"]);
	const payload = JSON.parse(String(result.stdout).trim());
	expect(payload.ok).toBe(true);
}

function expectLifecycleLoop(root: string): void {
	writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
	expectCli(root, [
		"n",
		"trim-probe",
		"-t",
		"synthetic",
		"--no-spec-required",
		"--reason",
		"synthetic",
	]);
	expectCli(root, ["st", "T-01"]);
	expectCli(root, ["d", "T-01", "-x", "test -f app.ts"]);
	expectCli(root, ["c"]);
}

function expectNoWritableRetiredOperations(data: {
	operations: { kind: string; path: string }[];
}): void {
	const retired = new Set<string>(retiredPaths);
	const violations = data.operations.filter(
		(operation) =>
			retired.has(operation.path) &&
			["create", "update-managed", "remove-stale", "conflict"].includes(
				operation.kind,
			),
	);
	expect(violations).toEqual([]);
}

function collectFiles(root: string, dir = root): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return collectFiles(root, path);
		return entry.isFile() ? [path.slice(root.length + 1)] : [];
	});
}

describe("scaffold trim retired template paths", () => {
	test("fresh install omits retired paths and passes strict plus lifecycle", () => {
		withProject((root) => {
			expect(
				retiredPaths.filter((path) => existsSync(join(root, path))),
			).toEqual([]);
			expectStrict(root);
			expectLifecycleLoop(root);
		});
	});

	test("update keeps untouched and edited retired files byte for byte", () => {
		withLegacyProject((root) => {
			for (const path of [retiredPaths[0], "docs/templates/plan.md"]) {
				writeFileSync(
					join(root, path),
					`${readFileSync(join(root, path), "utf8")}\nlocal edit\n`,
				);
			}
			const before = retiredHashes(root);
			const data = updateApply(root);
			expectNoWritableRetiredOperations(data);
			expect(retiredHashes(root)).toEqual(before);
			expectStrict(root);
			expectLifecycleLoop(root);
		});
	});

	test("second update has no writable operations", () => {
		withLegacyProject((root) => {
			updateApply(root);
			const before = retiredHashes(root);
			const second = updateApply(root);
			expect(
				second.operations.filter((operation) =>
					["create", "update-managed", "remove-stale", "conflict"].includes(
						operation.kind,
					),
				),
			).toEqual([]);
			expect(retiredHashes(root)).toEqual(before);
		});
	});

	test("remaining scaffold, help, and CLI errors do not point to retired paths", () => {
		withProject((root) => {
			const offenders: string[] = [];
			for (const path of collectFiles(root)) {
				if (
					path.startsWith(".git/") ||
					path.startsWith(".afol/data/") ||
					path.startsWith(".afol/wb/") ||
					path === ".agents/lock.json" ||
					path === ".agents/manifest.json" ||
					retiredPaths.includes(path as never)
				)
					continue;
				const text = readFileSync(join(root, path), "utf8");
				for (const retired of retiredPaths) {
					if (text.includes(retired)) offenders.push(`${path} -> ${retired}`);
				}
			}
			for (const args of [
				["--help"],
				["help"],
				["help", "init"],
				["help", "update"],
			]) {
				const output = String(runCli(root, args).stdout);
				for (const retired of retiredPaths) {
					if (output.includes(retired))
						offenders.push(`${args.join(" ")} -> ${retired}`);
				}
			}
			for (const path of collectFiles(join(repoRoot, "cli"))) {
				if (
					path.includes("generated/template.ts") ||
					path.includes("tests/") ||
					path.includes("scaffold-weight")
				)
					continue;
				const absolute = join(repoRoot, "cli", path);
				let text = "";
				try {
					text = readFileSync(absolute, "utf8");
				} catch {
					continue;
				}
				for (const retired of retiredPaths) {
					if (text.includes(retired)) offenders.push(`${path} -> ${retired}`);
				}
			}
			expect(offenders).toEqual([]);
		});
	});
});
