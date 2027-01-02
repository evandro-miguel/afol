import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	return spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, AFOL_CI: "1" },
	});
}

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "test",
	GIT_AUTHOR_EMAIL: "t@t",
	GIT_COMMITTER_NAME: "test",
	GIT_COMMITTER_EMAIL: "t@t",
};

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

function setup(name: string): string {
	const root = mkdtempSync(join(tmpdir(), `ds-${name}-`));
	writeProjectContract(root);
	writeFileSync(join(root, "notes.md"), "original content", "utf8");
	spawnSync("git", ["init", "-q", "."], { cwd: root, env: GIT_ENV });
	spawnSync("git", ["add", "-A"], { cwd: root, env: GIT_ENV });
	spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: root, env: GIT_ENV });
	return root;
}

function out(result: ReturnType<typeof spawnSync>): string {
	return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function emptySession(root: string): void {
	const created = runKernel(root, [
		"n",
		"mistaken",
		"--no-spec-required",
		"--reason",
		"test",
	]);
	expect(out(created)).toContain("session created");
}

function tryDiscard(root: string): ReturnType<typeof spawnSync> {
	return runKernel(root, ["c", "--discard", "--reason", "mistake"]);
}

describe("discard snapshot: the five tester holes", () => {
	test("content changed with mtime reset is refused", () => {
		const root = setup("mtime-reset");
		emptySession(root);
		writeFileSync(join(root, "notes.md"), "changed content", "utf8");
		// reset mtime to before the session started
		const past = new Date(Date.now() - 3_600_000);
		utimesSync(join(root, "notes.md"), past, past);
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("file deleted during session is refused", () => {
		const root = setup("deleted");
		emptySession(root);
		rmSync(join(root, "notes.md"));
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("file renamed during session is refused", () => {
		const root = setup("renamed");
		emptySession(root);
		renameSync(join(root, "notes.md"), join(root, "renamed.md"));
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("owner content changed inside .afol is refused", () => {
		const root = setup("inside-afol");
		mkdirSync(join(root, ".afol", "adm", "rules"), { recursive: true });
		writeFileSync(
			join(root, ".afol", "adm", "rules", "RULE-X.md"),
			"rule",
			"utf8",
		);
		emptySession(root);
		writeFileSync(
			join(root, ".afol", "adm", "rules", "RULE-X.md"),
			"changed rule",
			"utf8",
		);
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("empty commit made during session is refused", () => {
		const root = setup("commit");
		emptySession(root);
		spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "empty"], {
			cwd: root,
			env: GIT_ENV,
		});
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("a truly empty session still discards in one call", () => {
		const root = setup("clean");
		emptySession(root);
		const result = tryDiscard(root);
		expect(result.status).toBe(0);
		expect(out(result)).toContain("session discarded");
	});

	test("symlink retargeted during session is refused", () => {
		const root = setup("link-retarget");
		writeFileSync(join(root, "a.txt"), "a", "utf8");
		writeFileSync(join(root, "b.txt"), "b", "utf8");
		symlinkSync("a.txt", join(root, "link.txt"));
		emptySession(root);
		rmSync(join(root, "link.txt"));
		symlinkSync("b.txt", join(root, "link.txt"));
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("symlink replaced by a file is refused", () => {
		const root = setup("link-replaced");
		writeFileSync(join(root, "a.txt"), "a", "utf8");
		symlinkSync("a.txt", join(root, "link.txt"));
		emptySession(root);
		rmSync(join(root, "link.txt"));
		writeFileSync(join(root, "link.txt"), "now a file", "utf8");
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("symlink added during session is refused", () => {
		const root = setup("link-added");
		writeFileSync(join(root, "a.txt"), "a", "utf8");
		emptySession(root);
		symlinkSync("a.txt", join(root, "link.txt"));
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("symlink deleted during session is refused", () => {
		const root = setup("link-deleted");
		writeFileSync(join(root, "a.txt"), "a", "utf8");
		symlinkSync("a.txt", join(root, "link.txt"));
		emptySession(root);
		rmSync(join(root, "link.txt"));
		const result = tryDiscard(root);
		expect(result.status).not.toBe(0);
		expect(out(result)).toContain("cannot discard");
	});

	test("an untouched symlink still discards", () => {
		const root = setup("link-clean");
		writeFileSync(join(root, "a.txt"), "a", "utf8");
		symlinkSync("a.txt", join(root, "link.txt"));
		emptySession(root);
		const result = tryDiscard(root);
		expect(result.status).toBe(0);
		expect(out(result)).toContain("session discarded");
	});
});
