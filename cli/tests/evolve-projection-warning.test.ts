import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSession, newWorkstream } from "../services/workbench/lifecycle";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function mkRoot(name: string): string {
	return mkdtempSync(join(tmpdir(), `evo-projection-${name}-`));
}

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
	});
}

function writeProjectContract(root: string): void {
	mkdirSync(join(root, ".agents"), { recursive: true });
	writeFileSync(
		join(root, ".agents", "config.json"),
		JSON.stringify(
			{
				schema_version: 1,
				paths: {
					agents_dir: ".agents",
					mutable_dir: ".afol",
					wb_dir: ".afol/wb",
					active_session_file: ".afol/wb/.active_session",
					data_dir: ".afol/data",
					data_index_dir: ".afol/data/index",
					events_file: ".afol/data/events/events.jsonl",
				},
			},
			null,
			2,
		),
		"utf8",
	);
	writeFileSync(
		join(root, ".agents", "lock.json"),
		JSON.stringify({ schema_version: 1, locked: true }),
		"utf8",
	);
	mkdirSync(join(root, ".afol"), { recursive: true });
	writeFileSync(
		join(root, ".afol", "config.json"),
		JSON.stringify({
			schema_version: 1,
			project: {
				name: "projection-test",
				id: "6b7d91ca-496b-4f0c-8537-5c4993810d15",
				timezone: "UTC",
			},
			paths: {
				external_dir: ".afol/external",
				evolution_db: ".afol/state/evolution.db",
				evolution_data_dir: ".afol/data/evolution",
				evolution_events_dir: ".afol/data/events/evolution",
			},
			evolution: {
				enabled: true,
				suggestions: {
					first_session_of_day: true,
					dedupe_scope: "project",
					max_visible_per_day: 1,
					remind_skipped_next_day: true,
					deep_review_after_production_days: 5,
				},
				preferences: {
					soft_decay_after_production_days: 7,
					stop_guiding_after_production_days: 20,
					minimum_effective_confidence: 0.65,
					decay_curve: "linear",
				},
				recurrence: {
					minimum_occurrences: 3,
					minimum_distinct_sessions: 2,
					minimum_distinct_production_days: 2,
				},
				large_change: {
					changed_files: 20,
					changed_lines: 1000,
					critical_paths_trigger: true,
				},
				external: {
					mode: "explicit_import_only",
					storage: "normalized_sections",
					store_raw: false,
					redact_before_persist: true,
				},
				autonomy: {
					auto_observe: true,
					auto_refresh_preference_projections: true,
					auto_clean_derived_state: true,
					auto_apply_mode: "none",
				},
			},
		}),
		"utf8",
	);
}

function runLifecycle(root: string, theme: string): string {
	writeFileSync(join(root, "check.py"), "print(1)\n", "utf8");
	const created = newWorkstream(root, theme, {
		tasks: ["one task"],
		featureId: "F-30",
		parentSpec: "projection-warning-spec",
	});
	for (const [cmd, extra] of [
		["st", []],
		["d", ["-x", "python3 check.py"]],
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

function closeViaCli(root: string, session: string, json = false) {
	return runKernel(root, [
		"c",
		"--session",
		session,
		...(json ? ["--json"] : []),
	]);
}

function divergeProjection(root: string): void {
	// Simulate the round-11 split-commit state: the journal survives in git
	// but the SQLite db does not. Deleting the db triple reproduces it.
	for (const suffix of ["", "-wal", "-shm"]) {
		const path = join(root, ".afol", "state", `evolution.db${suffix}`);
		if (existsSync(path)) rmSync(path);
	}
}

describe("evolution projection mismatch close warning", () => {
	test("mismatched projection prints one guided line under 200 bytes", () => {
		const root = mkRoot("guided");
		try {
			writeProjectContract(root);
			const firstSession = runLifecycle(root, "first session");
			const firstClose = closeViaCli(root, firstSession);
			if (firstClose.status !== 0) {
				throw new Error(`first close failed: ${firstClose.stderr}`);
			}
			divergeProjection(root);
			const session = runLifecycle(root, "second session");
			const closed = closeViaCli(root, session);
			expect(closed.status).toBe(0);
			const warningLines = String(closed.stderr)
				.split("\n")
				.filter((line) => line.startsWith("warning:"));
			expect(warningLines).toHaveLength(1);
			const warning = warningLines[0] ?? "";
			expect(warning).toContain("close is safe");
			expect(warning).toContain("not recorded");
			expect(warning).toMatch(/owner[^;]*afol evolve repair --json/);
			expect(warning).not.toContain("ingest failed after durable commit");
			expect(Buffer.byteLength(warning, "utf8")).toBeLessThanOrEqual(200);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("mismatched projection close JSON carries the same facts as fields", () => {
		const root = mkRoot("json");
		try {
			writeProjectContract(root);
			const firstSession = runLifecycle(root, "first session");
			const firstClose = closeViaCli(root, firstSession);
			if (firstClose.status !== 0) {
				throw new Error(`first close failed: ${firstClose.stderr}`);
			}
			divergeProjection(root);
			const session = runLifecycle(root, "second session");
			const closed = closeViaCli(root, session, true);
			expect(closed.status).toBe(0);
			const envelope = JSON.parse(String(closed.stdout));
			expect(envelope.ok).toBe(true);
			const repair = envelope.data?.evolution_projection_repair;
			expect(repair).toMatchObject({
				close_safe: true,
				owner_command: "afol evolve repair --json",
			});
			expect(typeof repair?.not_recorded).toBe("string");
			const warnings: string[] = envelope.warnings ?? [];
			expect(warnings.some((w) => w.includes("close is safe"))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("library-level projection error produces the guided warning", () => {
		const root = mkRoot("seam");
		try {
			writeProjectContract(root);
			const session = runLifecycle(root, "seam session");
			const warnings = closeSession(
				root,
				session,
				{},
				{
					observerSeam: () => {
						throw new Error(
							"evolution db projection differs from canonical production-day journal",
						);
					},
				},
			);
			expect(
				warnings.some(
					(w) =>
						w.includes("close is safe") &&
						w.includes("afol evolve repair --json"),
				),
			).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("other observer failures keep the original raw format", () => {
		const root = mkRoot("raw");
		try {
			writeProjectContract(root);
			const session = runLifecycle(root, "raw session");
			const warnings = closeSession(
				root,
				session,
				{},
				{
					observerSeam: () => {
						throw new Error("injected observer failure");
					},
				},
			);
			expect(
				warnings.some((w) =>
					w.includes(
						"observer observation ingest failed after durable commit: injected observer failure",
					),
				),
			).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("healthy close output is unchanged", () => {
		const root = mkRoot("healthy");
		try {
			writeProjectContract(root);
			const session = runLifecycle(root, "healthy session");
			const closed = closeViaCli(root, session);
			expect(closed.status).toBe(0);
			expect(String(closed.stdout)).toBe(`session closed: ${session}\n`);
			expect(String(closed.stderr)).toBe("");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
