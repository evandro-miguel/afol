import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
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
	return mkdtempSync(join(tmpdir(), `close-commit-${name}-`));
}

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
	});
}

function git(cwd: string, args: string[]): string {
	const result = gitMayFail(cwd, args);
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
	return String(result.stdout);
}

function gitMayFail(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync(
		"git",
		["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
		{
			cwd,
			encoding: "utf8",
			env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
		},
	);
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
}

function setupDoneSession(
	root: string,
	tasks: string[] = ["one task"],
	doneCount?: number,
): { session: string; taskIds: string[] } {
	writeFileSync(join(root, "check.py"), "print(1)\n", "utf8");
	const created = newWorkstream(root, "close commit hint", {
		tasks,
		featureId: "F-30",
		parentSpec: "close-commit-hint-spec",
	});
	const taskIds = tasks.map((_, index) => `T-0${index + 1}`);
	for (const taskId of taskIds.slice(0, doneCount ?? taskIds.length)) {
		const started = runKernel(root, [
			"st",
			taskId,
			"--session",
			created.session,
		]);
		if (started.status !== 0) {
			throw new Error(`st failed: ${started.stderr}${started.stdout}`);
		}
		const done = runKernel(root, [
			"d",
			taskId,
			"--session",
			created.session,
			"-x",
			"python3 check.py",
		]);
		if (done.status !== 0) {
			throw new Error(`d failed: ${done.stderr}${done.stdout}`);
		}
	}
	return { session: created.session, taskIds };
}

function initGitProject(root: string): void {
	git(root, ["init", "-q", "."]);
	git(root, ["add", "-A"]);
	git(root, ["commit", "-qm", "setup"]);
}

function afolPorcelainCount(root: string): number {
	const out = git(root, [
		"status",
		"--porcelain",
		"--untracked-files=all",
		"--",
		".afol",
	]);
	return out
		.split("\n")
		.filter((line) => line.length > 0 && !line.startsWith("??")).length;
}

describe("close commit-order hint", () => {
	test("git repo with tracked .afol prints the one-commit line with the changed-file count", () => {
		const root = mkRoot("tracked");
		try {
			writeProjectContract(root);
			const { session } = setupDoneSession(root);
			initGitProject(root);
			const closed = runKernel(root, ["close", "--session", session]);
			expect(closed.status).toBe(0);
			const count = afolPorcelainCount(root);
			expect(count).toBeGreaterThan(0);
			expect(closed.stdout).toContain(`close changed ${count} tracked files`);
			expect(closed.stdout).toContain("one commit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("close JSON output carries the same facts as fields", () => {
		const root = mkRoot("json");
		try {
			writeProjectContract(root);
			const { session } = setupDoneSession(root);
			initGitProject(root);
			const closed = runKernel(root, ["close", "--session", session, "--json"]);
			expect(closed.status).toBe(0);
			const envelope = JSON.parse(String(closed.stdout));
			const count = afolPorcelainCount(root);
			expect(envelope.data.tracked_files_changed).toBe(count);
			expect(envelope.data.commit_hint).toContain("one commit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("ignored .afol prints no commit hint", () => {
		const root = mkRoot("ignored");
		try {
			writeFileSync(join(root, ".gitignore"), ".afol\n", "utf8");
			writeProjectContract(root);
			const { session } = setupDoneSession(root);
			initGitProject(root);
			const closed = runKernel(root, ["close", "--session", session]);
			expect(closed.status).toBe(0);
			expect(closed.stdout).not.toContain("one commit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("project without git prints no commit hint", () => {
		const root = mkRoot("nogit");
		try {
			writeProjectContract(root);
			const { session } = setupDoneSession(root);
			const closed = runKernel(root, ["close", "--session", session]);
			expect(closed.status).toBe(0);
			expect(closed.stdout).toContain("session closed");
			expect(closed.stdout).not.toContain("one commit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("linked worktree prints the commit hint", () => {
		const root = mkRoot("worktree");
		const wt = `${root}-wt`;
		try {
			writeProjectContract(root);
			const { session } = setupDoneSession(root);
			initGitProject(root);
			git(root, ["worktree", "add", "-q", wt, "-b", "wt-branch"]);
			const closed = runKernel(wt, ["close", "--session", session]);
			expect(closed.status).toBe(0);
			const count = afolPorcelainCount(wt);
			expect(count).toBeGreaterThan(0);
			expect(closed.stdout).toContain(`close changed ${count} tracked files`);
			expect(closed.stdout).toContain("one commit");
		} finally {
			gitMayFail(root, ["worktree", "remove", "--force", wt]);
			rmSync(root, { recursive: true, force: true });
			rmSync(wt, { recursive: true, force: true });
		}
	});

	test("close with a carried open task still prints the commit hint", () => {
		const root = mkRoot("carry");
		try {
			writeProjectContract(root);
			const { session } = setupDoneSession(
				root,
				["finished work", "open work"],
				1,
			);
			initGitProject(root);
			const closed = runKernel(root, [
				"close",
				"--session",
				session,
				"--carry-open",
				"--reason",
				"carried",
			]);
			expect(closed.status).toBe(0);
			expect(closed.stdout).toContain("continuation created");
			expect(closed.stdout).toContain("one commit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("done commit-order hint", () => {
	test("batch done finishing the last tasks prints the close-commit hint", () => {
		const root = mkRoot("batch");
		try {
			writeProjectContract(root);
			writeFileSync(join(root, "check.py"), "print(1)\n", "utf8");
			const created = newWorkstream(root, "batch done", {
				tasks: ["first", "second"],
			});
			for (const taskId of ["T-01", "T-02"]) {
				const started = runKernel(root, [
					"st",
					taskId,
					"--session",
					created.session,
				]);
				expect(started.status).toBe(0);
			}
			const done = runKernel(root, [
				"d",
				"T-01..T-02",
				"--session",
				created.session,
				"-x",
				"python3 check.py",
			]);
			expect(done.status).toBe(0);
			expect(done.stdout).toContain("one commit");
			expect(done.stdout).toContain("after the last edit");
			expect(done.stdout).toContain("afol c");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("batch done JSON carries the commit facts as fields", () => {
		const root = mkRoot("batch-json");
		try {
			writeProjectContract(root);
			writeFileSync(join(root, "check.py"), "print(1)\n", "utf8");
			const created = newWorkstream(root, "batch done json", {
				tasks: ["first", "second"],
			});
			for (const taskId of ["T-01", "T-02"]) {
				const started = runKernel(root, [
					"st",
					taskId,
					"--session",
					created.session,
				]);
				expect(started.status).toBe(0);
			}
			const done = runKernel(root, [
				"d",
				"T-01..T-02",
				"--session",
				created.session,
				"-x",
				"python3 check.py",
				"--json",
			]);
			expect(done.status).toBe(0);
			const envelope = JSON.parse(String(done.stdout));
			expect(envelope.data.commit_hint).toContain("one commit");
			expect(envelope.data.commit_hint).toContain("after the last edit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("done with tasks still open prints no close hint", () => {
		const root = mkRoot("open-tasks");
		try {
			writeProjectContract(root);
			writeFileSync(join(root, "check.py"), "print(1)\n", "utf8");
			const created = newWorkstream(root, "open tasks", {
				tasks: ["first", "second"],
			});
			const started = runKernel(root, [
				"st",
				"T-01",
				"--session",
				created.session,
			]);
			expect(started.status).toBe(0);
			const done = runKernel(root, [
				"d",
				"T-01",
				"--session",
				created.session,
				"-x",
				"python3 check.py",
			]);
			expect(done.status).toBe(0);
			expect(done.stdout).not.toContain("afol c");
			expect(done.stdout).not.toContain("one commit");
			const started2 = runKernel(root, [
				"st",
				"T-02",
				"--session",
				created.session,
			]);
			expect(started2.status).toBe(0);
			const doneJson = runKernel(root, [
				"d",
				"T-02",
				"--session",
				created.session,
				"-x",
				"python3 check.py",
				"--json",
			]);
			expect(doneJson.status).toBe(0);
			const envelope = JSON.parse(String(doneJson.stdout));
			expect(envelope.data.commit_hint).toContain("one commit");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("template guidance", () => {
	test("the agent-facing template close section states the one-commit order", () => {
		const template = readFileSync(
			join(process.cwd(), "src/project-template/AGENTS.md"),
			"utf8",
		);
		expect(template).toContain("one commit");
		expect(template).toContain("Then one commit, code and `.afol` together.");
	});
});
