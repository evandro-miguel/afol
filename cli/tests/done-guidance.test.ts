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
import {
	newWorkstream,
	recordEvidence,
	startTask,
} from "../services/workbench/lifecycle";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function mkRoot(name: string): string {
	return mkdtempSync(join(tmpdir(), `done-guidance-${name}-`));
}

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

function setupTask(name: string): {
	root: string;
	session: string;
	evidencePath: string;
} {
	const root = mkRoot(name);
	writeProjectContract(root);
	const created = newWorkstream(root, `done guidance ${name}`);
	startTask(root, { session: created.session, taskId: "T-01" });
	return { root, session: created.session, evidencePath: created.evidencePath };
}

type FailureFixture = {
	name: string;
	command: string;
	status: string;
	setup?: (root: string) => void;
	extraArgs?: string[];
};

const failureFixtures: FailureFixture[] = [
	{
		name: "real-test-failure",
		command: "python3 check.py",
		status: "failed",
		setup: (root) =>
			writeFileSync(
				join(root, "check.py"),
				"print('R10_CHILD_MARKER')\nraise SystemExit(1)\n",
			),
	},
	{
		// round-29: a missing first word is refused before execution, so the
		// spawn-failure path is exercised through a leading "!" (shell negation
		// shape), which the pre-flight rule intentionally skips.
		name: "missing-program",
		command: "! missing-r10-program --version",
		status: "spawn_failed",
	},
	{
		name: "no-permission",
		command: "./noexec.sh",
		status: "spawn_failed",
		setup: (root) =>
			writeFileSync(join(root, "noexec.sh"), "#!/bin/sh\nexit 0\n", {
				mode: 0o644,
			}),
	},
	{
		name: "timeout",
		command: 'python3 -c "import time; time.sleep(5)"',
		status: "timed_out",
		extraArgs: ["--verification-timeout-ms", "50"],
	},
	{
		name: "output-limit",
		command:
			'python3 -c "print((chr(82)+chr(49)+chr(48)+chr(95)+chr(79)+chr(85)+chr(84))*150000)"',
		status: "output_limit",
	},
	{
		name: "signal",
		command:
			'python3 -c "import os,signal; os.kill(os.getpid(), signal.SIGTERM)"',
		status: "signaled",
	},
];

describe("done failure next-step guidance", () => {
	for (const fixture of failureFixtures) {
		test(`failed check explains recovery without child output: ${fixture.name}`, () => {
			const { root, session, evidencePath } = setupTask(fixture.name);
			try {
				fixture.setup?.(root);
				const proc = runKernel(root, [
					"done",
					"T-01",
					"--session",
					session,
					"-x",
					fixture.command,
					...(fixture.extraArgs ?? []),
					"--json",
				]);
				expect(proc.status).toBe(1);
				const payload = JSON.parse(proc.stdout as string) as {
					error?: { hint?: string };
					data?: Record<string, unknown>;
				};
				const data = payload.data ?? {};
				const message = String(payload.error?.hint ?? "");
				const lines = message.split("\n");
				expect(lines.length).toBeLessThanOrEqual(4);
				expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(600);
				expect(message).toContain(`status=${fixture.status}`);
				expect(message).toContain(`cwd=${root}`);
				expect(message).toContain("shell=no");
				expect(message).toContain("output hidden");
				expect(message).toContain("run it yourself");
				expect(data).toMatchObject({
					verification_status: fixture.status,
					verification_cwd: root,
					verification_shell: false,
					child_output_hidden: true,
				});
				expect(typeof data.verification_command).toBe("string");
				expect(typeof data.rerun_command).toBe("string");
				const persistedPaths = [
					evidencePath,
					join(root, ".afol", "data", "events", "events.jsonl"),
					join(root, ".afol", "wb", session, ".verification-runs.jsonl"),
				];
				const persisted = persistedPaths
					.filter((path) => existsSync(path))
					.map((path) => readFileSync(path, "utf8"))
					.join("\n");
				const combined = `${proc.stdout}\n${proc.stderr}\n${persisted}`;
				expect(combined).not.toContain("R10_CHILD_MARKER");
				expect(combined).not.toContain("R10_OUT");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

	test("human failure output is at most four short lines and its rerun command reproduces the failure", () => {
		const { root, session } = setupTask("human-rerun");
		try {
			writeFileSync(
				join(root, "check.py"),
				"print('R10_CHILD_MARKER')\nraise SystemExit(1)\n",
			);
			const proc = runKernel(root, [
				"done",
				"T-01",
				"--session",
				session,
				"-x",
				"python3 check.py",
			]);
			expect(proc.status).toBe(1);
			const message = String(proc.stderr).trim();
			const lines = message.split("\n");
			expect(lines.length).toBeLessThanOrEqual(4);
			expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(600);
			expect(lines[0]).toContain(
				`--test failed: exit=1 status=failed cwd=${root} shell=no`,
			);
			const rerun = lines
				.find((line) => line.includes("run it yourself to see it:"))
				?.split("run it yourself to see it:")[1]
				?.trim();
			expect(rerun).toBe("python3 check.py");
			const reproduced = spawnSync(rerun ?? "", {
				cwd: root,
				shell: true,
				encoding: "utf8",
			});
			expect(reproduced.status).toBe(1);
			expect(`${reproduced.stdout}\n${reproduced.stderr}`).toContain(
				"R10_CHILD_MARKER",
			);
			expect(message).not.toContain("R10_CHILD_MARKER");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("refused declared evidence names why it does not count and the recovery form", () => {
		const { root, session } = setupTask("declared-refusal");
		try {
			const declared = recordEvidence(root, {
				session,
				taskId: "T-01",
				command: "R36 final: synthetic proof",
				result: "passed",
				provenance: "declared",
			});
			const proc = runKernel(root, [
				"done",
				"T-01",
				"--session",
				session,
				"--json",
			]);
			expect(proc.status).toBe(2);
			const payload = JSON.parse(proc.stdout as string) as {
				error?: { message?: string };
				data?: Record<string, unknown>;
			};
			const message = String(payload.error?.message ?? "");
			expect(message).toContain(`${declared.id} is declared, not observed`);
			expect(message).toContain(
				`afol done -S ${session} -T T-01 -x "<put your real verification command here>"`,
			);
			expect(payload.data).toMatchObject({
				evidence_id: declared.id,
				evidence_provenance: "declared",
				evidence_rejection: "declared_not_observed",
			});
			expect(typeof payload.data?.recovery_command).toBe("string");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("argv shell misuse keeps the existing upfront repair form", () => {
		const { root, session } = setupTask("shell-misuse");
		try {
			const proc = runKernel(root, [
				"done",
				"T-01",
				"--session",
				session,
				"-x",
				"cd /tmp/fake && python3 a.py && python3 b.py",
			]);
			expect(proc.status).toBe(2);
			expect(String(proc.stderr)).toContain("one program without a shell");
			expect(String(proc.stderr)).toContain("bash -c");
			expect(String(proc.stderr)).toContain("cd /tmp/fake && python3 a.py");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
