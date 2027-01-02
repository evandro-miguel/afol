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
	test("retrying done with the identical check does not re-execute it", () => {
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
			expect(execCount(counter)).toBe(1);
			expect(`${retry.stdout}${retry.stderr}`).toContain("reusing");
			expect(`${retry.stdout}${retry.stderr}`).toContain("not re-executed");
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
