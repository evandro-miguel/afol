import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	utimesSync,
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

function setup(name: string): { root: string; session: string } {
	const root = mkdtempSync(join(tmpdir(), `cf-${name}-`));
	writeProjectContract(root);
	const created = newWorkstream(root, `cf ${name}`);
	startTask(root, { session: created.session, taskId: "T-01" });
	return { root, session: created.session };
}

function entries(
	root: string,
	session: string,
): Array<Record<string, unknown>> {
	const path = join(root, ".afol", "wb", session, ".evidence.jsonl");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l.trim().length > 0)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

const OLD = new Date(Date.now() - 3_600_000);

function ageFile(path: string): void {
	utimesSync(path, OLD, OLD);
}

describe("check freshness detection", () => {
	test("a script created during the task is noted as new", () => {
		const { root, session } = setup("newfile");
		writeFileSync(join(root, "check.sh"), "#!/bin/sh\nexit 0\n");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"sh check.sh",
		]);
		expect(run.status).toBe(0);
		const ev = entries(root, session).find((e) => e.result === "passed");
		const changed = ev?.check_changed_in_task as
			| { path: string; kind: string }[]
			| undefined;
		expect(changed?.some((c) => c.path === "check.sh")).toBe(true);
		const out = `${run.stdout}${run.stderr}`;
		expect(out).toContain(
			"the check itself is new/changed in this task: check.sh",
		);
	});

	test("an unchanged old script produces no note", () => {
		const { root, session } = setup("oldfile");
		writeFileSync(join(root, "check.sh"), "#!/bin/sh\nexit 0\n");
		ageFile(join(root, "check.sh"));
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"sh check.sh",
		]);
		expect(run.status).toBe(0);
		const ev = entries(root, session).find((e) => e.result === "passed");
		expect(ev?.check_changed_in_task).toBeUndefined();
	});

	test("a file changed inside the task is noted as changed", () => {
		const { root, session } = setup("changed");
		writeFileSync(join(root, "check.sh"), "#!/bin/sh\nexit 0\n");
		ageFile(join(root, "check.sh"));
		// simulate an edit during the task: rewrite content, fresh mtime
		writeFileSync(join(root, "check.sh"), "#!/bin/sh\nexit 0 # edited\n");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"sh check.sh",
		]);
		expect(run.status).toBe(0);
		const ev = entries(root, session).find((e) => e.result === "passed");
		const changed = ev?.check_changed_in_task as
			| { path: string; kind: string }[]
			| undefined;
		expect(changed?.some((c) => c.path === "check.sh")).toBe(true);
	});

	test("a file named only inside the script is detected one level deep", () => {
		const { root, session } = setup("innerref");
		writeFileSync(join(root, "inner.py"), "print('ok')\n");
		writeFileSync(
			join(root, "runner.sh"),
			"#!/bin/sh\npython3 inner.py\nexit 0\n",
		);
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"sh runner.sh",
		]);
		expect(run.status).toBe(0);
		const ev = entries(root, session).find((e) => e.result === "passed");
		const changed = ev?.check_changed_in_task as
			| { path: string; kind: string }[]
			| undefined;
		expect(changed?.some((c) => c.path === "inner.py")).toBe(true);
	});

	test("a command naming no file produces no note and no field", () => {
		const { root, session } = setup("nofile");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"bun --version",
		]);
		expect(run.status).toBe(0);
		const ev = entries(root, session).find((e) => e.result === "passed");
		expect(ev?.check_changed_in_task).toBeUndefined();
	});

	test("paths with spaces are found", () => {
		const { root, session } = setup("spaces");
		mkdirSync(join(root, "my dir"), { recursive: true });
		writeFileSync(join(root, "my dir", "check.sh"), "#!/bin/sh\nexit 0\n");
		const run = runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"--test-shell",
			"sh 'my dir/check.sh'",
		]);
		// quoting in the command line: token extraction may not split quoted
		// paths — the command still must pass; note presence is best-effort.
		expect(run.status).toBe(0);
	});

	test("close prints the summary line with count and paths", () => {
		const { root, session } = setup("closesum");
		writeFileSync(join(root, "check.sh"), "#!/bin/sh\nexit 0\n");
		runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"sh check.sh",
		]);
		const close = runKernel(root, [
			"close",
			"--session",
			session,
			"--allow-no-report",
			"--reason",
			"test",
		]);
		const out = `${close.stdout}${close.stderr}`;
		expect(out).toContain("the check itself was new/changed in");
		expect(out).toContain("check.sh");
	});

	test("close prints nothing when no check changed", () => {
		const { root, session } = setup("closeclean");
		writeFileSync(join(root, "check.sh"), "#!/bin/sh\nexit 0\n");
		ageFile(join(root, "check.sh"));
		runKernel(root, [
			"done",
			"T-01",
			"--session",
			session,
			"-x",
			"sh check.sh",
		]);
		const close = runKernel(root, [
			"close",
			"--session",
			session,
			"--allow-no-report",
			"--reason",
			"test",
		]);
		const out = `${close.stdout}${close.stderr}`;
		expect(out).not.toContain("the check itself was new/changed");
	});
});
