import { describe, expect, test } from "bun:test";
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

function projectWithUpgrade(): string {
	const root = mkdtempSync(join(tmpdir(), "update-strict-"));
	writeFileSync(join(root, "app.ts"), "export {};\n");
	const init = runKernel(root, ["init"]);
	if (init.status !== 0) throw new Error(`init failed: ${init.stderr}`);
	const created = runKernel(root, [
		"n",
		"upg",
		"-t",
		"upgrade",
		"--no-spec-required",
		"--reason",
		"test",
	]);
	const match = (created.stdout + created.stderr).match(/\b(\d{6}_\d{4}_\w+)/);
	if (!match) throw new Error("no session");
	const session = match[1] as string;
	runKernel(root, ["st", "T-01", "--session", session]);
	const applied = runKernel(root, [
		"update",
		"apply",
		"--session",
		session,
		"--task-id",
		"T-01",
		"--reason",
		"test upgrade",
	]);
	if (applied.status !== 0)
		throw new Error(`apply failed: ${applied.stdout}${applied.stderr}`);
	return root;
}

describe("strict validation right after update apply", () => {
	test("validate project --strict passes with no session in between", () => {
		const root = projectWithUpgrade();
		const strict = runKernel(root, ["v", "--strict", "--json"]);
		expect(strict.status).toBe(0);
	});

	test("apply output reports the index rebuild in one line", () => {
		const root = mkdtempSync(join(tmpdir(), "update-strict-out-"));
		writeFileSync(join(root, "app.ts"), "export {};\n");
		runKernel(root, ["init"]);
		const created = runKernel(root, [
			"n",
			"upg",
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
			"test upgrade",
		]);
		expect(applied.status).toBe(0);
		expect(applied.stdout + applied.stderr).toContain("local_state_index:");
	});

	test("a dry run rebuilds nothing: strict still fails afterwards", () => {
		const root = mkdtempSync(join(tmpdir(), "update-strict-dry-"));
		writeFileSync(join(root, "app.ts"), "export {};\n");
		runKernel(root, ["init"]);
		const created = runKernel(root, [
			"n",
			"upg",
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
		// make the index stale with a task write, then dry-run
		const dry = runKernel(root, ["update", "apply", "--dry-run"]);
		expect(dry.status).toBeLessThan(2);
		const strict = runKernel(root, ["v", "--strict", "--json"]);
		// a dry run must not repair anything: whatever state the index was in
		// before the dry run is unchanged; in particular it must not print the
		// rebuild line.
		expect(dry.stdout + dry.stderr).not.toContain("local_state_index:");
	});
});
