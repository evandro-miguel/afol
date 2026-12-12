import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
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
import { runBootstrapCommand } from "../commands/bootstrap";
import { planBootstrapCleanup } from "../services/bootstrap/cleanup";
import * as durable from "../services/io/durable-sync";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runBootstrap(
	target: string,
	args: string[] = [],
): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, "bootstrap", target, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function writeLegacyTargetFixture(targetRoot: string): void {
	const agentsRoot = join(targetRoot, ".agents");
	const legacyPyRoot = join(agentsRoot, "legacy");
	const legacyVenv = join(legacyPyRoot, ".venv");
	const runtimeCache = join(agentsRoot, "runtime");
	const legacyVenvCache = join(legacyVenv, "__pycache__");

	mkdirSync(legacyPyRoot, { recursive: true });
	mkdirSync(runtimeCache, { recursive: true });
	mkdirSync(join(agentsRoot, "scripts"), { recursive: true });
	mkdirSync(legacyVenv, { recursive: true });
	mkdirSync(legacyVenvCache, { recursive: true });

	writeFileSync(
		join(agentsRoot, "scripts", "bootstrap.py"),
		"print('legacy script')",
		"utf8",
	);
	writeFileSync(
		join(runtimeCache, "runtime.py"),
		"print('runtime shim')",
		"utf8",
	);
	writeFileSync(join(agentsRoot, "agents"), "# legacy adapter wrapper", "utf8");
	writeFileSync(
		join(agentsRoot, "agents-mcp"),
		"# legacy adapter wrapper",
		"utf8",
	);
	writeFileSync(join(legacyPyRoot, "uv.lock"), "legacy uv lock", "utf8");
	writeFileSync(
		join(legacyPyRoot, "pyproject.toml"),
		"[project]\\nname = 'legacy'\\n",
		"utf8",
	);
	writeFileSync(join(legacyPyRoot, ".python-version"), "3.13", "utf8");
	writeFileSync(join(legacyVenv, "env.py"), "print('venv')", "utf8");
	writeFileSync(join(legacyVenvCache, "cache.pyc"), "venv cache", "utf8");

	mkdirSync(join(agentsRoot, "keep"), { recursive: true });
	writeFileSync(join(agentsRoot, "keep", "project-owned.md"), "keep", "utf8");
	const managedPaths = [
		"scripts/bootstrap.py",
		"runtime/runtime.py",
		"agents",
		"agents-mcp",
		"legacy/uv.lock",
		"legacy/pyproject.toml",
		"legacy/.python-version",
		"legacy/.venv/env.py",
		"legacy/.venv/__pycache__/cache.pyc",
	];
	const managedHashes = Object.fromEntries(
		managedPaths.map((path) => [
			`.agents/${path}`,
			createHash("sha256")
				.update(readFileSync(join(agentsRoot, path)))
				.digest("hex"),
		]),
	);
	const ownership = { "project-owned": [".agents/manifest.json"] };
	writeFileSync(
		join(agentsRoot, "manifest.json"),
		`${JSON.stringify({ managed_hashes: managedHashes, ownership }, null, 2)}\n`,
		"utf8",
	);
}

function assertLegacyArtifactsRemoved(targetRoot: string): void {
	expect(existsSync(join(targetRoot, ".agents", "scripts"))).toBe(false);
	expect(existsSync(join(targetRoot, ".agents", "runtime"))).toBe(false);
	expect(existsSync(join(targetRoot, ".agents", "agents"))).toBe(false);
	expect(existsSync(join(targetRoot, ".agents", "agents-mcp"))).toBe(false);
	expect(existsSync(join(targetRoot, ".agents", "legacy", "uv.lock"))).toBe(
		false,
	);
	expect(
		existsSync(join(targetRoot, ".agents", "legacy", "pyproject.toml")),
	).toBe(false);
	expect(
		existsSync(join(targetRoot, ".agents", "legacy", ".python-version")),
	).toBe(false);
	expect(existsSync(join(targetRoot, ".agents", "legacy", ".venv"))).toBe(
		false,
	);
	expect(
		existsSync(join(targetRoot, ".agents", "legacy", ".venv", "__pycache__")),
	).toBe(false);
}

describe("bootstrap cleanup of legacy Python scaffold", () => {
	test("archive intent is durable before rename and a failed rename never rolls back an unperformed move", async () => {
		const root = mkdtempSync(join(tmpdir(), "bootstrap-archive-intent-"));
		const rename = fs.renameSync;
		let observed = false;
		let rootSynced = false;
		let rootSyncedBeforeMove = false;
		const sync = durable.syncDirectoryDurablyIfSupported;
		const syncSpy = spyOn(
			durable,
			"syncDirectoryDurablyIfSupported",
		).mockImplementation((dir, opts) => {
			sync(dir, opts);
			if (
				dir === root &&
				readdirSync(root).some((name) =>
					name.startsWith(".afol-bootstrap-transaction-"),
				)
			)
				rootSynced = true;
		});
		const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (String(to).includes("/.afol/data/migrations/") && !observed) {
				const dir = readdirSync(root).find((name) =>
					name.startsWith(".afol-bootstrap-transaction-"),
				);
				rootSyncedBeforeMove = rootSynced;
				const journal = JSON.parse(
					readFileSync(join(root, dir ?? "", "transaction.json"), "utf8"),
				);
				observed = journal.moves.some(
					(move: { from: string; to: string }) =>
						join(root, move.from) === from && join(root, move.to) === to,
				);
				throw new Error("Injected archive rename failure");
			}
			rename(from, to);
		});
		try {
			expect(await runBootstrapCommand([root])).toBe(0);
			rootSynced = false;
			writeLegacyTargetFixture(root);
			expect(await runBootstrapCommand([root, "--cleanup-obsolete"])).toBe(2);
			expect(observed).toBe(true);
			expect(rootSyncedBeforeMove).toBe(true);
			expect(existsSync(join(root, ".agents/scripts/bootstrap.py"))).toBe(true);
			expect(
				readdirSync(root).some((name) =>
					name.startsWith(".afol-bootstrap-transaction-"),
				),
			).toBe(false);
		} finally {
			spy.mockRestore();
			syncSpy.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("legacy hash aliases must agree before archival", () => {
		const root = mkdtempSync(join(tmpdir(), "legacy-alias-"));
		try {
			writeLegacyTargetFixture(root);
			const path = join(root, ".agents/manifest.json");
			const manifest = JSON.parse(readFileSync(path, "utf8"));
			const hashes = manifest.managed_hashes;
			const script = ".agents/scripts/bootstrap.py";
			const hash = hashes[script];
			delete hashes[script];
			for (const alias of [`./${script}`, "scripts/bootstrap.py"]) {
				hashes[alias] = hash;
				writeFileSync(path, JSON.stringify(manifest));
				expect(
					planBootstrapCleanup(root).candidates.some(
						(c) => c.path === script || c.path === ".agents/scripts",
					),
				).toBe(true);
				delete hashes[alias];
			}
			hashes[script] = hash;
			hashes["scripts/bootstrap.py"] = "changed";
			writeFileSync(path, JSON.stringify(manifest));
			expect(
				planBootstrapCleanup(root).candidates.some(
					(c) => c.path === script || c.path === ".agents/scripts",
				),
			).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("explicit project-owned and ignored paths override matching legacy hashes", () => {
		const target = mkdtempSync(join(tmpdir(), "bootstrap-cleanup-ownership-"));
		try {
			writeLegacyTargetFixture(target);
			const manifestPath = join(target, ".agents", "manifest.json");
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
				ownership: Record<string, string[]>;
			};
			manifest.ownership["project-owned"]?.push(".agents/scripts/bootstrap.py");
			manifest.ownership.ignored = [".agents/runtime/runtime.py"];
			writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

			const preview = runBootstrap(target, [
				"--dry-run",
				"--cleanup-obsolete",
				"--verbose",
			]);
			expect(preview.status).toBe(0);
			expect(preview.stdout).not.toContain("cleanup-pending .agents/scripts ");
			expect(preview.stdout).not.toContain("cleanup-pending .agents/runtime ");
			expect(preview.stdout).toContain("cleanup=6");

			const apply = runBootstrap(target, ["--cleanup-obsolete"]);
			expect(apply.status).toBe(0);
			expect(
				readFileSync(
					join(target, ".agents", "scripts", "bootstrap.py"),
					"utf8",
				),
			).toBe("print('legacy script')");
			expect(
				readFileSync(join(target, ".agents", "runtime", "runtime.py"), "utf8"),
			).toBe("print('runtime shim')");
		} finally {
			rmSync(target, { recursive: true, force: true });
		}
	});

	test("does not classify unowned custom skill metadata for cleanup", () => {
		const target = mkdtempSync(
			join(tmpdir(), "bootstrap-cleanup-custom-skill-"),
		);
		try {
			const skill = join(target, ".agents", "skills", "local-python-skill");
			mkdirSync(skill, { recursive: true });
			writeFileSync(join(skill, "pyproject.toml"), "[project]\nname='local'\n");
			const sharedFiles = [
				join(target, ".agents", "scripts", "project-script.py"),
				join(target, ".agents", "runtime", "project-runtime.py"),
			];
			for (const path of sharedFiles) {
				mkdirSync(join(path, ".."), { recursive: true });
				writeFileSync(path, "project-owned\n", "utf8");
			}
			const proc = runBootstrap(target, [
				"--dry-run",
				"--cleanup-obsolete",
				"--verbose",
			]);
			expect(proc.status).toBe(0);
			expect(proc.stdout).not.toContain("cleanup-pending .agents/skills/");
			expect(proc.stdout).toContain("cleanup=0");
			const apply = runBootstrap(target, ["--cleanup-obsolete"]);
			expect(apply.status).toBe(0);
			expect(readFileSync(join(skill, "pyproject.toml"), "utf8")).toContain(
				"local",
			);
			for (const path of sharedFiles) {
				expect(readFileSync(path, "utf8")).toBe("project-owned\n");
			}
		} finally {
			rmSync(target, { recursive: true, force: true });
		}
	});

	test("keeps modified files when the recorded scaffold hash no longer matches", () => {
		const target = mkdtempSync(join(tmpdir(), "bootstrap-cleanup-drifted-"));
		try {
			writeLegacyTargetFixture(target);
			const script = join(target, ".agents", "scripts", "bootstrap.py");
			writeFileSync(script, "local replacement\n", "utf8");
			const preview = runBootstrap(target, [
				"--dry-run",
				"--cleanup-obsolete",
				"--verbose",
			]);
			expect(preview.status).toBe(0);
			expect(preview.stdout).not.toContain("cleanup-pending .agents/scripts ");
			const apply = runBootstrap(target, ["--cleanup-obsolete"]);
			expect(apply.status).toBe(0);
			expect(readFileSync(script, "utf8")).toBe("local replacement\n");
		} finally {
			rmSync(target, { recursive: true, force: true });
		}
	});

	test("dry-run reports legacy cleanup and preserves files", () => {
		const target = mkdtempSync(join(tmpdir(), "bootstrap-cleanup-dry-run-"));
		try {
			writeLegacyTargetFixture(target);

			const proc = runBootstrap(target, [
				"--dry-run",
				"--cleanup-obsolete",
				"--verbose",
			]);
			expect(proc.status).toBe(0);
			expect(proc.stdout as string).toContain(
				"cleanup-pending .agents/scripts legacy-script-root",
			);
			expect(proc.stdout as string).toContain(
				"cleanup-pending .agents/runtime legacy-runtime-root",
			);
			expect(proc.stdout as string).toContain("cleanup=8");
			expect(proc.stdout as string).toContain("mode=dry-run");

			expect(existsSync(join(target, ".agents", "scripts"))).toBe(true);
			expect(existsSync(join(target, ".agents", "runtime"))).toBe(true);
			expect(existsSync(join(target, ".agents", "legacy", "uv.lock"))).toBe(
				true,
			);
			expect(
				existsSync(join(target, ".agents", "legacy", "pyproject.toml")),
			).toBe(true);
			expect(
				existsSync(join(target, ".agents", "legacy", ".python-version")),
			).toBe(true);
			expect(existsSync(join(target, ".agents", "legacy", ".venv"))).toBe(true);
			expect(
				existsSync(join(target, ".agents", "legacy", ".venv", "__pycache__")),
			).toBe(true);
			expect(
				existsSync(join(target, ".agents", "keep", "project-owned.md")),
			).toBe(true);
		} finally {
			rmSync(target, { recursive: true, force: true });
		}
	});

	test("apply archives only verified legacy artifacts with --cleanup-obsolete", () => {
		const target = mkdtempSync(join(tmpdir(), "bootstrap-cleanup-apply-"));
		try {
			writeLegacyTargetFixture(target);

			const noopCleanupProc = runBootstrap(target);
			expect(noopCleanupProc.status).toBe(0);
			expect(noopCleanupProc.stdout).toContain("cleanup=8");
			expect(existsSync(join(target, ".agents", "scripts"))).toBe(true);
			expect(existsSync(join(target, ".agents", "legacy", "uv.lock"))).toBe(
				true,
			);

			const cleanupProc = runBootstrap(target, [
				"--cleanup-obsolete",
				"--verbose",
			]);
			expect(cleanupProc.status).toBe(0);
			expect(cleanupProc.stdout).toContain(
				"cleanup-archived .agents/scripts legacy-script-root",
			);
			expect(cleanupProc.stdout).toContain(
				"cleanup-archived .agents/runtime legacy-runtime-root",
			);
			assertLegacyArtifactsRemoved(target);
			const archiveRoot = join(target, ".afol", "data", "migrations");
			const archivedScripts = readdirSync(archiveRoot).find((name) =>
				name.endsWith("_bootstrap-obsolete"),
			);
			if (!archivedScripts)
				throw new Error("Expected obsolete archive directory");
			expect(
				existsSync(
					join(
						archiveRoot,
						archivedScripts,
						".agents",
						"scripts",
						"bootstrap.py",
					),
				),
			).toBe(true);
			expect(
				readFileSync(
					join(
						archiveRoot,
						archivedScripts,
						".agents",
						"scripts",
						"bootstrap.py",
					),
					"utf8",
				),
			).toBe("print('legacy script')");
			expect(
				existsSync(join(target, ".agents", "keep", "project-owned.md")),
			).toBe(true);
		} finally {
			rmSync(target, { recursive: true, force: true });
		}
	});
});
