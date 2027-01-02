import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, AFOL_TEST: "1" },
	});
}

function out(r: ReturnType<typeof spawnSync>): string {
	return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

function makeProject(): string {
	const root = mkdtempSync(join(tmpdir(), "afol-nexttruth-"));
	spawnSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "README.md"), "fixture\n", "utf8");
	spawnSync("git", ["add", "README.md"], { cwd: root });
	spawnSync(
		"git",
		["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
		{ cwd: root },
	);
	const init = runKernel(root, ["init"]);
	if (init.status !== 0) throw new Error(`init failed: ${out(init)}`);
	return root;
}

function makeSession(root: string, theme = "work"): string {
	const r = runKernel(root, [
		"new",
		theme,
		"-t",
		"T-01 first task",
		"--no-spec-required",
		"--reason",
		"test",
	]);
	const match = out(r).match(/session created: (\S+)/);
	if (!match) throw new Error(`new failed: ${out(r)}`);
	return match[1] ?? "";
}

/** Extract every next-command line an error prints (next: or Next:). */
function nextLines(text: string): string[] {
	const lines: string[] = [];
	for (const line of text.split("\n")) {
		const m = line.trim().match(/^[Nn]ext:\s+(afol .+)$/);
		if (m) lines.push((m[1] ?? "").trim());
	}
	return lines;
}

/**
 * A line is a marked template when every placeholder is said in words
 * (angle brackets containing at least two words) — never a bare <cmd>.
 */
function isMarkedTemplate(line: string): boolean {
	const placeholders = line.match(/<[^>]*>/g) ?? [];
	if (placeholders.length === 0) return false;
	return placeholders.every((p) => p.slice(1, -1).trim().includes(" "));
}

function expectLineTruthful(root: string, line: string, label: string): void {
	// the line must never contain a bare single-token placeholder
	const bare = line.match(/<[a-z]+>/g) ?? [];
	expect(`${label}: bare placeholders ${bare.join(",")}`).toBe(
		`${label}: bare placeholders `,
	);
	// type it exactly as printed, as an agent would (afol = the kernel)
	const args = line.replace(/^afol /, "");
	const r = runKernel(root, splitLine(args));
	if ((r.status ?? 1) !== 0) {
		// nonzero is only acceptable for a marked template
		expect({
			label,
			line,
			template: isMarkedTemplate(line),
			rc: r.status,
			out: out(r).slice(0, 300),
		}).toMatchObject({ template: true });
	}
}

/** minimal shell-ish split honoring double quotes */
function splitLine(s: string): string[] {
	const parts: string[] = [];
	const re = /"([^"]*)"|(\S+)/g;
	let m = re.exec(s);
	while (m !== null) {
		parts.push(m[1] ?? m[2] ?? "");
		m = re.exec(s);
	}
	return parts;
}

function checkRefusal(root: string, args: string[], label: string): string[] {
	const r = runKernel(root, args);
	const text = out(r);
	expect(`${label} must refuse`).toBe(`${label} must refuse`);
	if ((r.status ?? 1) === 0)
		throw new Error(`${label}: expected refusal, got exit 0`);
	const lines = nextLines(text);
	if (lines.length === 0)
		throw new Error(
			`${label}: refusal printed no next command:\n${text.slice(0, 400)}`,
		);
	for (const line of lines) {
		expectLineTruthful(root, line, label);
	}
	return lines;
}

describe("next-line truth: every printed next command works or is a marked template", () => {
	test("new without a theme", () => {
		const root = makeProject();
		try {
			checkRefusal(root, ["new"], "new-no-theme");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("new missing --reason value", () => {
		const root = makeProject();
		try {
			checkRefusal(
				root,
				["new", "blind", "--no-spec-required", "--reason"],
				"new-missing-reason",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("new missing -t value", () => {
		const root = makeProject();
		try {
			checkRefusal(
				root,
				["new", "blind", "--no-spec-required", "--reason", "r", "-t"],
				"new-missing-task",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("start on an already-started task", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			// same-session duplicate start is benign by design (round 36):
			// rc 0, "already started", and the printed next line must still work
			const r = runKernel(root, ["start", "--session", sid, "--task-id", "T-01"]);
			if ((r.status ?? 1) !== 0)
				throw new Error(`start-in-progress: expected benign rc 0:\n${out(r).slice(0, 300)}`);
			if (!out(r).includes("already started"))
				throw new Error("start-in-progress: missing already-started line");
			for (const line of nextLines(out(r))) {
				expectLineTruthful(root, line, "start-in-progress");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("start with a nonexistent session names a real one", () => {
		const root = makeProject();
		try {
			makeSession(root);
			checkRefusal(
				root,
				["start", "--session", "NOPE", "--task-id", "T-01"],
				"start-nope-session",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("start missing --task-id value", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			checkRefusal(
				root,
				["start", "--session", sid, "--task-id"],
				"start-missing-taskid-value",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("done without evidence", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			checkRefusal(
				root,
				["done", "--session", sid, "--task-id", "T-01"],
				"done-no-evidence",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("done with a noop verification", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			checkRefusal(
				root,
				["done", "--session", sid, "--task-id", "T-01", "-x", "true"],
				"done-noop",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("close with open tasks", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			checkRefusal(root, ["close", "--session", sid], "close-open-tasks");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("evidence positional form", () => {
		const root = makeProject();
		try {
			const sid = makeSession(root);
			runKernel(root, ["st", "T-01", "--session", sid]);
			checkRefusal(
				root,
				["evidence", "T-01", "test -f README.md", "pass"],
				"evidence-positional",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("validate with an unknown flag", () => {
		const root = makeProject();
		try {
			checkRefusal(root, ["validate", "project", "--bogus"], "validate-bogus");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("local-state rebuild with an unknown flag", () => {
		const root = makeProject();
		try {
			checkRefusal(
				root,
				["local-state", "rebuild", "--bogus"],
				"local-state-bogus",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("update preview with an unknown flag", () => {
		const root = makeProject();
		try {
			checkRefusal(
				root,
				["update", "preview", "--bogus"],
				"update-preview-bogus",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
