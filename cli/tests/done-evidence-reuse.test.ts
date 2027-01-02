import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newWorkstream, startTask } from "../services/workbench/lifecycle";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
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
}

function setup(name: string): {
	root: string;
	session: string;
	counter: string;
} {
	const root = mkdtempSync(join(tmpdir(), `done-reuse-${name}-`));
	writeProjectContract(root);
	const counter = join(root, "execs.txt");
	writeFileSync(
		join(root, "check.sh"),
		`#!/bin/sh\necho x >> "${counter}"\nexit 0\n`,
	);
	const created = newWorkstream(root, `reuse ${name}`);
	startTask(root, { session: created.session, taskId: "T-01" });
	return { root, session: created.session, counter };
}

function execCount(counter: string): number {
	return existsSync(counter)
		? readFileSync(counter, "utf8").trim().split("\n").length
		: 0;
}

describe("done reuses byte-identical passing observed evidence", () => {
	test("non-git project: no fingerprint, identical check runs again", () => {
		const { root, session, counter } = setup("retry");
		try {
			const cmd = "sh check.sh";
			const first = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				cmd,
			]);
			expect(first.status).toBe(0);
			expect(execCount(counter)).toBe(1);
			const retry = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				cmd,
			]);
			expect(retry.status).toBe(0);
			expect(execCount(counter)).toBe(2);
			expect(`${retry.stdout}${retry.stderr}`).not.toContain("not re-executed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a byte-different command still executes", () => {
		const { root, session, counter } = setup("different");
		try {
			const first = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"sh check.sh",
			]);
			expect(first.status).toBe(0);
			const second = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"sh ./check.sh",
			]);
			expect(execCount(counter)).toBe(2);
			expect(`${second.stdout}${second.stderr}`).not.toContain(
				"not re-executed",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("failed observed evidence is never reused", () => {
		const root = mkdtempSync(join(tmpdir(), "done-reuse-failed-"));
		try {
			writeProjectContract(root);
			const counter = join(root, "execs.txt");
			writeFileSync(
				join(root, "check.sh"),
				`#!/bin/sh\necho x >> "${counter}"\nif [ -f "${join(root, "pass.flag")}" ]; then exit 0; fi\nexit 1\n`,
			);
			const created = newWorkstream(root, "reuse failed");
			startTask(root, { session: created.session, taskId: "T-01" });
			const failing = runKernel(root, [
				"d",
				"-S",
				created.session,
				"-T",
				"T-01",
				"-x",
				"sh check.sh",
			]);
			expect(failing.status).not.toBe(0);
			expect(execCount(counter)).toBe(1);
			writeFileSync(join(root, "pass.flag"), "1");
			const passing = runKernel(root, [
				"d",
				"-S",
				created.session,
				"-T",
				"T-01",
				"-x",
				"sh check.sh",
			]);
			expect(execCount(counter)).toBe(2);
			expect(passing.status).toBe(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("stale worktree never reuses evidence", () => {
	function gitSetup(root: string): void {
		spawnSync("git", ["init", "-q", "."], { cwd: root });
		writeFileSync(join(root, "code.txt"), "good");
		writeFileSync(
			join(root, "check.sh"),
			`#!/bin/sh\necho x >> "${join(root, "execs.txt")}"\ngrep -q good code.txt || exit 1\nexit 0\n`,
		);
		spawnSync("git", ["add", "-A"], { cwd: root });
		spawnSync(
			"git",
			["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "i"],
			{ cwd: root },
		);
	}

	function execCount(root: string): number {
		const c = join(root, "execs.txt");
		return existsSync(c)
			? readFileSync(c, "utf8").trim().split("\n").length
			: 0;
	}

	function setupGitTask(
		name: string,
		multi = false,
	): { root: string; session: string } {
		const root = mkdtempSync(join(tmpdir(), `done-stale-${name}-`));
		writeProjectContract(root);
		gitSetup(root);
		const created = multi
			? newWorkstream(root, `stale ${name}`, {
					tasks: ["first task", "second task"],
				})
			: newWorkstream(root, `stale ${name}`);
		startTask(root, { session: created.session, taskId: "T-01" });
		if (multi) startTask(root, { session: created.session, taskId: "T-02" });
		return { root, session: created.session };
	}

	const staleCases: {
		name: string;
		mutate: (root: string) => void;
		checkStillPasses?: boolean;
	}[] = [
		{
			name: "tracked-edit",
			mutate: (root) => writeFileSync(join(root, "code.txt"), "bad"),
		},
		{
			name: "new-untracked-file",
			mutate: (root) => writeFileSync(join(root, "extra.txt"), "new"),
			checkStillPasses: true,
		},
		{
			name: "staged-change",
			mutate: (root) => {
				writeFileSync(join(root, "code.txt"), "bad");
				spawnSync("git", ["add", "code.txt"], { cwd: root });
			},
		},
		{
			name: "new-commit",
			mutate: (root) => {
				writeFileSync(join(root, "code.txt"), "bad");
				spawnSync("git", ["add", "code.txt"], { cwd: root });
				spawnSync(
					"git",
					[
						"-c",
						"user.email=t@t",
						"-c",
						"user.name=t",
						"commit",
						"-qm",
						"break",
					],
					{ cwd: root },
				);
			},
		},
	];

	for (const c of staleCases) {
		test(`${c.name}: identical done re-executes and refuses`, () => {
			const { root, session } = setupGitTask(c.name);
			try {
				const first = runKernel(root, [
					"d",
					"-S",
					session,
					"-T",
					"T-01",
					"-x",
					"sh check.sh",
				]);
				expect(first.status).toBe(0);
				expect(execCount(root)).toBe(1);
				c.mutate(root);
				const retry = runKernel(root, [
					"d",
					"-S",
					session,
					"-T",
					"T-01",
					"-x",
					"sh check.sh",
				]);
				expect(execCount(root)).toBe(2);
				if (!c.checkStillPasses) expect(retry.status).not.toBe(0);
				expect(`${retry.stdout}${retry.stderr}`).not.toContain(
					"not re-executed",
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

	test("unchanged tree still reuses: 1 execution", () => {
		const { root, session } = setupGitTask("unchanged");
		try {
			runKernel(root, ["d", "-S", session, "-T", "T-01", "-x", "sh check.sh"]);
			const retry = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"sh check.sh",
			]);
			expect(execCount(root)).toBe(1);
			expect(retry.status).toBe(0);
			expect(`${retry.stdout}${retry.stderr}`).toContain("not re-executed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("ignored-file change is invisible: reuse discloses it in the warning", () => {
		const { root, session } = setupGitTask("ignored");
		try {
			writeFileSync(join(root, ".gitignore"), "secret-input.txt\n");
			writeFileSync(join(root, "secret-input.txt"), "one");
			spawnSync("git", ["add", ".gitignore"], { cwd: root });
			spawnSync(
				"git",
				["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "ign"],
				{ cwd: root },
			);
			runKernel(root, ["d", "-S", session, "-T", "T-01", "-x", "sh check.sh"]);
			writeFileSync(join(root, "secret-input.txt"), "two");
			const retry = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"sh check.sh",
			]);
			expect(execCount(root)).toBe(1);
			expect(`${retry.stdout}${retry.stderr}`).toContain("ignored");
			expect(`${retry.stdout}${retry.stderr}`).toContain("--no-reuse");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("--no-reuse forces a real run on an unchanged tree", () => {
		const { root, session } = setupGitTask("noreuse");
		try {
			runKernel(root, ["d", "-S", session, "-T", "T-01", "-x", "sh check.sh"]);
			const retry = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01",
				"-x",
				"sh check.sh",
				"--no-reuse",
			]);
			expect(execCount(root)).toBe(2);
			expect(`${retry.stdout}${retry.stderr}`).not.toContain("not re-executed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("batch path: unchanged tree gives 1 execution total", () => {
		const { root, session } = setupGitTask("batch", true);
		try {
			const first = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01..T-02",
				"-x",
				"sh check.sh",
			]);
			expect(first.status).toBe(0);
			expect(execCount(root)).toBe(1);
			const retry = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01..T-02",
				"-x",
				"sh check.sh",
			]);
			expect(execCount(root)).toBe(1);
			expect(`${retry.stdout}${retry.stderr}`).toContain("not re-executed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("batch path: tracked edit re-executes once for all tasks", () => {
		const { root, session } = setupGitTask("batchstale", true);
		try {
			runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01..T-02",
				"-x",
				"sh check.sh",
			]);
			expect(execCount(root)).toBe(1);
			writeFileSync(join(root, "code.txt"), "bad");
			const retry = runKernel(root, [
				"d",
				"-S",
				session,
				"-T",
				"T-01..T-02",
				"-x",
				"sh check.sh",
			]);
			expect(execCount(root)).toBe(2);
			expect(`${retry.stdout}${retry.stderr}`).not.toContain("not re-executed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
