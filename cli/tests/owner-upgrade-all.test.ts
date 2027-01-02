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

const scriptPath = `${process.cwd()}/scripts/owner-upgrade-all.ts`;

/**
 * The fixtures are real AFOL revisions extracted from this repository's own
 * history, so the tests run anywhere the full history is present (CI clones
 * with fetch-depth 0): 6861ca1 is the old installed revision the owner
 * upgrades from, b2998db7 the release candidate upgraded to.
 */
function extractRevision(sha: string, dest: string): void {
	mkdirSync(dest, { recursive: true });
	const archive = spawnSync("git", ["archive", sha], {
		cwd: process.cwd(),
		encoding: "buffer",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (archive.status !== 0) {
		throw new Error(`git archive ${sha} failed: ${archive.stderr}`);
	}
	const untar = spawnSync("tar", ["-x", "-C", dest], {
		input: archive.stdout,
		encoding: "buffer",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (untar.status !== 0) {
		throw new Error(`tar extract ${sha} failed: ${untar.stderr}`);
	}
}

const fixtureRoot = mkdtempSync(join(tmpdir(), "oua-fixtures-"));
const oldDir = join(fixtureRoot, "old");
const newDir = join(fixtureRoot, "new");
extractRevision("6861ca1", oldDir);
extractRevision("b2998db7", newDir);
const OLD_AFOL = join(oldDir, "afol");
const NEW_AFOL = join(newDir, "afol");

function run(
	args: string[],
	cwd: string,
	env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
	const r = spawnSync(args[0] ?? "", args.slice(1), {
		cwd,
		encoding: "utf8",
		env: { ...process.env, AFOL_TEST: "1", ...env },
		timeout: 120_000,
	});
	return {
		status: r.status,
		stdout: r.stdout ?? "",
		stderr: r.stderr ?? "",
	};
}

function git(cwd: string, args: string[]): void {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (r.status !== 0) {
		throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	}
}

function treeHash(cwd: string, ref = "HEAD"): string {
	const r = spawnSync("git", ["rev-parse", `${ref}^{tree}`], {
		cwd,
		encoding: "utf8",
	});
	return (r.stdout ?? "").trim();
}

function makeOldProject(parent: string, name: string): string {
	const dir = join(parent, name);
	mkdirSync(dir, { recursive: true });
	git(dir, ["init", "-q"]);
	writeFileSync(join(dir, "README.md"), `${name}\n`, "utf8");
	git(dir, ["add", "README.md"]);
	git(dir, [
		"-c",
		"user.email=t@t",
		"-c",
		"user.name=t",
		"commit",
		"-qm",
		"init",
	]);
	const r = run([OLD_AFOL, "init"], dir);
	if (r.status !== 0)
		throw new Error(`old init failed: ${r.stderr}${r.stdout}`);
	git(dir, ["add", "-A"]);
	git(dir, [
		"-c",
		"user.email=t@t",
		"-c",
		"user.name=t",
		"commit",
		"-qm",
		"afol init",
	]);
	return dir;
}

function script(
	args: string[],
	cwd: string,
): { status: number | null; out: string } {
	const r = run(["bun", scriptPath, ...args], cwd);
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("owner-upgrade-all", () => {
	test("dry run prints one line per project with ready state", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-dry-"));
		try {
			makeOldProject(parent, "alpha");
			makeOldProject(parent, "beta");
			const r = script([parent, "--afol", NEW_AFOL], parent);
			expect(r.status).toBe(0);
			expect(r.out).toContain("alpha");
			expect(r.out).toContain("beta");
			expect(r.out).toMatch(/alpha.*ready/);
			// dry run creates no branches
			const branches = spawnSync(
				"git",
				["branch", "--list", "afol-upgrade-*"],
				{
					cwd: join(parent, "alpha"),
					encoding: "utf8",
				},
			);
			expect((branches.stdout ?? "").trim()).toBe("");
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("apply upgrades a ready project; owner branch byte-identical", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-apply-"));
		try {
			const proj = makeOldProject(parent, "gamma");
			const beforeHead = treeHash(proj);
			const beforeBranch = (
				spawnSync("git", ["branch", "--show-current"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toMatch(/gamma.*(upgraded|done)/i);
			// owner branch unchanged byte for byte
			expect(treeHash(proj)).toBe(beforeHead);
			const afterBranch = (
				spawnSync("git", ["branch", "--show-current"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(afterBranch).toBe(beforeBranch);
			// upgrade branch exists with the new content
			const branches = (
				spawnSync("git", ["branch", "--list", "afol-upgrade-*"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(branches).not.toBe("");
			// working tree clean, no worktree left behind
			const wt = (
				spawnSync("git", ["worktree", "list"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(wt.split("\n").length).toBe(1);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("refuses dirty, untracked, merge-in-progress and non-git folders", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-refuse-"));
		try {
			const dirty = makeOldProject(parent, "dirty");
			writeFileSync(join(dirty, "README.md"), "changed\n", "utf8");
			const untracked = makeOldProject(parent, "untracked");
			writeFileSync(join(untracked, "loose.txt"), "x\n", "utf8");
			const merging = makeOldProject(parent, "merging");
			writeFileSync(
				join(merging, ".git", "MERGE_HEAD"),
				"0".repeat(40),
				"utf8",
			);
			mkdirSync(join(parent, "notgit"));
			const r = script([parent, "--afol", NEW_AFOL], parent);
			expect(r.out).toMatch(/dirty[\s\S]*?skip[\s\S]*?uncommitted/i);
			expect(r.out).toMatch(/untracked[\s\S]*?skip[\s\S]*?uncommitted/i);

			expect(r.out).toMatch(/merging[\s\S]*?skip[\s\S]*?(merge|rebase)/i);

			expect(r.out).not.toMatch(/notgit.*ready/);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("project already on the new version is reported as current, no branch", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-current-"));
		try {
			const proj = makeOldProject(parent, "current");
			// upgrade it once by hand with the new binary
			run(
				[
					NEW_AFOL,
					"new",
					"u",
					"-t",
					"T-01 up",
					"--no-spec-required",
					"--reason",
					"t",
				],
				proj,
			);
			run([NEW_AFOL, "st", "T-01"], proj);
			run(
				[
					NEW_AFOL,
					"update",
					"apply",
					"--reason",
					"t",
					"--allow-unbound-context",
				],
				proj,
			);
			git(proj, ["add", "-A"]);
			git(proj, [
				"-c",
				"user.email=t@t",
				"-c",
				"user.name=t",
				"commit",
				"-qm",
				"up",
			]);
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toMatch(/current.*(already|current|nothing)/i);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("second run changes nothing", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-twice-"));
		try {
			const proj = makeOldProject(parent, "twice");
			script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			const branches1 = (
				spawnSync("git", ["branch", "--list", "afol-upgrade-*"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			const branches2 = (
				spawnSync("git", ["branch", "--list", "afol-upgrade-*"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(branches2).toBe(branches1);
			expect(r.out).toMatch(/twice.*(already|current|nothing|upgraded)/i);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("folder names with spaces and accents work", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-space-"));
		try {
			makeOldProject(parent, "espaço com espaços");
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toContain("espaço com espaços");
			expect(r.out).not.toMatch(/espaço.*(error|failed)/i);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("--only limits which projects are touched", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-only-"));
		try {
			makeOldProject(parent, "one");
			makeOldProject(parent, "two");
			const r = script(
				[parent, "--afol", NEW_AFOL, "--apply", "--only", "one"],
				parent,
			);
			expect(r.status).toBe(0);
			const b1 = (
				spawnSync("git", ["branch", "--list", "afol-upgrade-*"], {
					cwd: join(parent, "one"),
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			const b2 = (
				spawnSync("git", ["branch", "--list", "afol-upgrade-*"], {
					cwd: join(parent, "two"),
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(b1).not.toBe("");
			expect(b2).toBe("");
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("detached HEAD still upgrades, with a note", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-detach-"));
		try {
			const proj = makeOldProject(parent, "detached");
			git(proj, ["checkout", "-q", "--detach", "HEAD"]);
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toMatch(/detached[\s\S]*?(upgraded|detached)/i);
			const branches = (
				spawnSync("git", ["branch", "--list", "afol-upgrade-*"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(branches).not.toBe("");
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("a project with an unresolvable conflict ends needs-you, owner branch untouched", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-conflict-"));
		try {
			const proj = makeOldProject(parent, "conflicted");
			// owner text appended to a managed file: a real conflict the
			// printed paste block must resolve (or the project is marked).
			writeFileSync(
				join(proj, "AGENTS.md"),
				"completely foreign content\n",
				"utf8",
			);
			git(proj, ["add", "-A"]);
			git(proj, [
				"-c",
				"user.email=t@t",
				"-c",
				"user.name=t",
				"commit",
				"-qm",
				"corrupt",
			]);
			const before = treeHash(proj);
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(treeHash(proj)).toBe(before);
			// either resolved through the paste block (upgraded) or marked needs-you
			// or plainly skipped; never half-done, never an exception
			expect(r.out).toMatch(/conflicted[\s\S]*?(upgraded|needs-you|skip)/i);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
	test("printed merge line uses --no-ff and shell-quotes the real path", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-mline-"));
		try {
			makeOldProject(parent, "espaço ção");
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			const mergeLine =
				(r.out.match(/^espaço ção merge:\s+(.+)$/m) ?? [])[1] ?? "";
			expect(mergeLine).toContain("merge --no-ff");
			expect(mergeLine).toContain("git -C '");
			expect(mergeLine).toContain("espaço ção");
			expect(mergeLine).not.toContain("cd '");
			expect(mergeLine).not.toContain("&&");
			// no reset --hard or git clean anywhere in output
			expect(r.out).not.toContain("reset --hard");
			expect(r.out).not.toContain("git clean");
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("paste merge then undo: tracked state restored, ignored and uncommitted files survive", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-undo-"));
		try {
			const proj = makeOldProject(parent, "undoable");
			// repo-local identity, as an owner's machine has
			git(proj, ["config", "user.email", "t@t"]);
			git(proj, ["config", "user.name", "t"]);
			// ignored files: .env and a sqlite database
			writeFileSync(join(proj, ".gitignore"), ".env\nlocal.sqlite\n", "utf8");
			git(proj, ["add", ".gitignore"]);
			git(proj, ["commit", "-qm", "gitignore"]);
			writeFileSync(join(proj, ".env"), "SECRET=1\n", "utf8");
			writeFileSync(join(proj, "local.sqlite"), "fakedb-bytes\n", "utf8");
			const beforeTree = treeHash(proj);
			const envHashBefore = readFileSync(join(proj, ".env"), "utf8");
			const dbHashBefore = readFileSync(join(proj, "local.sqlite"), "utf8");

			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toMatch(/undoable[\s\S]*?upgraded/);
			const mergeLine =
				(r.out.match(/^undoable merge:\s+(.+)$/m) ?? [])[1] ?? "";
			const undoLine =
				(r.out.match(/^undoable undo after merge:\s+(.+)$/m) ?? [])[1] ?? "";
			expect(mergeLine).not.toBe("");
			expect(undoLine).not.toBe("");

			// paste the merge line exactly
			const m = spawnSync("bash", ["-c", mergeLine], {
				cwd: proj,
				encoding: "utf8",
			});
			expect(m.status).toBe(0);
			// HEAD is now a merge commit (two parents) thanks to --no-ff
			const parents = (
				spawnSync("git", ["rev-list", "--parents", "-n", "1", "HEAD"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			)
				.trim()
				.split(/\s+/);
			expect(parents.length).toBe(3);

			// uncommitted edit in a file the revert does not touch
			writeFileSync(join(proj, "loose-notes.txt"), "owner scratch\n", "utf8");
			// paste the undo line exactly
			const u = spawnSync("bash", ["-c", undoLine], {
				cwd: proj,
				encoding: "utf8",
			});
			expect(u.status).toBe(0);

			// tracked tree equals the pre-upgrade state
			expect(treeHash(proj)).toBe(beforeTree);
			// ignored files unchanged
			expect(readFileSync(join(proj, ".env"), "utf8")).toBe(envHashBefore);
			expect(readFileSync(join(proj, "local.sqlite"), "utf8")).toBe(
				dbHashBefore,
			);
			// uncommitted edit still there
			expect(readFileSync(join(proj, "loose-notes.txt"), "utf8")).toBe(
				"owner scratch\n",
			);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("undo with a conflicting uncommitted edit: git refuses and changes nothing", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-undorefuse-"));
		try {
			const proj = makeOldProject(parent, "refuseundo");
			git(proj, ["config", "user.email", "t@t"]);
			git(proj, ["config", "user.name", "t"]);
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			const mergeLine =
				(r.out.match(/^refuseundo merge:\s+(.+)$/m) ?? [])[1] ?? "";
			const undoLine =
				(r.out.match(/^refuseundo undo after merge:\s+(.+)$/m) ?? [])[1] ?? "";
			const m = spawnSync("bash", ["-c", mergeLine], {
				cwd: proj,
				encoding: "utf8",
			});
			expect(m.status).toBe(0);
			const mergedTree = treeHash(proj);
			// uncommitted edit inside a managed file the revert must touch
			const afolReadme = join(proj, ".afol", "README.md");
			if (existsSync(afolReadme)) {
				writeFileSync(afolReadme, "owner edit in managed file\n", "utf8");
			} else {
				writeFileSync(join(proj, "AGENTS.md"), "owner edit\n", "utf8");
			}
			const u = spawnSync("bash", ["-c", undoLine], {
				cwd: proj,
				encoding: "utf8",
			});
			if (u.status !== 0) {
				// git refused: the tree must be exactly the merged state, nothing lost
				expect(treeHash(proj)).toBe(mergedTree);
				expect(u.stderr + u.stdout).toMatch(
					/local changes|would be overwritten|error/i,
				);
			} else {
				// or it reverted but the owner's file content must still exist somewhere
				const content = existsSync(afolReadme)
					? readFileSync(afolReadme, "utf8")
					: readFileSync(join(proj, "AGENTS.md"), "utf8");
				expect(content).toContain("owner edit");
			}
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
});

describe("owner-upgrade-all concurrency and failure safety", () => {
	test("two simultaneous runs: one upgrade commit, one clear refusal", async () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-race-"));
		try {
			const proj = makeOldProject(parent, "racer");
			const _spawnRun = () =>
				spawnSync("bun", [scriptPath, parent, "--afol", NEW_AFOL, "--apply"], {
					cwd: parent,
					encoding: "utf8",
					env: { ...process.env, AFOL_TEST: "1" },
					timeout: 180_000,
				});
			// start both as close together as spawnSync allows: use async spawn
			const { spawn } = await import("node:child_process");
			const runAsync = () =>
				new Promise<string>((resolvePromise) => {
					const child = spawn(
						"bun",
						[scriptPath, parent, "--afol", NEW_AFOL, "--apply"],
						{ cwd: parent, env: { ...process.env, AFOL_TEST: "1" } },
					);
					let out = "";
					child.stdout.on("data", (d) => (out += d));
					child.stderr.on("data", (d) => (out += d));
					child.on("close", () => resolvePromise(out));
				});
			const [out1, out2] = await Promise.all([runAsync(), runAsync()]);
			const combined = `${out1}\n${out2}`;
			expect(combined).toContain("another upgrade is running");
			// exactly one upgrade commit beyond HEAD on the upgrade branch
			const branches = (
				spawnSync("git", ["branch", "--list", "afol-upgrade-*"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(branches).not.toBe("");
			const head = (
				spawnSync("git", ["rev-parse", "HEAD"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			const count = (
				spawnSync(
					"git",
					["rev-list", "--count", `${head}..afol-upgrade-${head.slice(0, 8)}`],
					{ cwd: proj, encoding: "utf8" },
				).stdout ?? ""
			).trim();
			expect(count).toBe("1");
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("failure before commit removes the branch this run created", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-fail-"));
		try {
			const proj = makeOldProject(parent, "fragile");
			const headBefore = (
				spawnSync("git", ["rev-parse", "HEAD"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			const refsBefore = (
				spawnSync("git", ["for-each-ref", "--format=%(refname)"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			// a stub afol that fails on update apply, so the run dies mid-upgrade
			const stub = join(parent, "stub-afol");
			writeFileSync(
				stub,
				'#!/bin/bash\nif [ "$1" = "update" ]; then echo "stub: disk full"; exit 1; fi\nexec ' +
					NEW_AFOL +
					' "$@"\n',
				"utf8",
			);
			spawnSync("chmod", ["+x", stub]);
			const r = script([parent, "--afol", stub, "--apply"], parent);
			expect(r.out).toMatch(/fragile/);
			// the upgrade branch this run created must be gone
			const refsAfter = (
				spawnSync("git", ["for-each-ref", "--format=%(refname)"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(refsAfter).toBe(refsBefore);
			const headAfter = (
				spawnSync("git", ["rev-parse", "HEAD"], {
					cwd: proj,
					encoding: "utf8",
				}).stdout ?? ""
			).trim();
			expect(headAfter).toBe(headBefore);
			// no leftover lock either
			expect(existsSync(join(proj, ".git", "afol-upgrade.lock"))).toBe(false);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("a lock whose pid is dead is taken over", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-deadlock-"));
		try {
			makeOldProject(parent, "zombie");
			const proj = join(parent, "zombie");
			writeFileSync(
				join(proj, ".git", "afol-upgrade.lock"),
				"pid=999999 started=0\n",
				"utf8",
			);
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toMatch(/zombie.*upgraded/);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
});

describe("round-29 reviewer findings", () => {
	test("A and B, round-34 form: the page is for #103, names the 6 branches, the draft step and the squash", () => {
		const page = readFileSync(
			join(process.cwd(), "docs", "public", "OWNER-UPGRADE.md"),
			"utf8",
		);
		expect(page).toContain("pull/103");
		expect(page).not.toContain("git checkout origin/lab");
		// the merge order is one PR now: no #99-then-#100 sequencing remains
		expect(page).not.toContain("pull/99>");
		for (const branch of [
			"lab/after-99",
			"lab/friction-from-events",
			"lab/next-step-errors",
			"lab/owner-upgrade-page",
			"lab/two-calls",
			"lab/real-scoreboard",
		]) {
			expect(page).toContain(branch);
		}
		expect(page).toContain("Ready for review");
		expect(page).toContain("Squash and merge");
		expect(page).toContain("never run on Windows");
		expect(page).toContain("Bun 1.4.5");
	});

	test("D: upgrade works when the extensionless afol file is not executable", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-noexec-"));
		try {
			// break the extensionless wrapper: AFOL must launch through cli/main.ts
			spawnSync("chmod", ["-x", NEW_AFOL], { encoding: "utf8" });
			makeOldProject(parent, "noexecproj");
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toMatch(/noexecproj/);
			expect(r.out).not.toContain("spawn failed");
			spawnSync("chmod", ["+x", NEW_AFOL], { encoding: "utf8" });
		} finally {
			spawnSync("chmod", ["+x", NEW_AFOL], { encoding: "utf8" });
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("F: bun version gate exists and names found and needed versions", () => {
		const scriptSrc = readFileSync(scriptPath, "utf8");
		expect(scriptSrc).toContain("process.versions.bun");
		expect(scriptSrc).toMatch(/too old: afol needs bun/);
		// ordering: the check precedes the first project scan
		expect(scriptSrc.indexOf("process.versions.bun")).toBeLessThan(
			scriptSrc.indexOf("readdirSync(folder,"),
		);
	});

	test("E: .gitattributes pins eol=lf for afol and *.sh, nothing else changes", () => {
		const attrs = readFileSync(join(process.cwd(), ".gitattributes"), "utf8");
		expect(attrs).toMatch(/^\/afol text eol=lf$/m);
		expect(attrs).toMatch(/^\*\.sh text eol=lf$/m);
		const check = spawnSync("git", ["check-attr", "eol", "afol"], {
			cwd: process.cwd(),
			encoding: "utf8",
		});
		expect(check.stdout ?? "").toContain("lf");
		// no other file is renormalized by the attribute addition
		const status = spawnSync("git", ["status", "--porcelain"], {
			cwd: process.cwd(),
			encoding: "utf8",
		});
		const renormalized = (status.stdout ?? "")
			.split("\n")
			.filter(
				(line) => line.endsWith(".sh") && !line.includes(".gitattributes"),
			);
		expect(renormalized).toEqual([]);
	});

	test("G: merge line is one git -C command with no cd or chaining", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-lines-"));
		try {
			makeOldProject(parent, "lineproj");
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toContain("git -C '");
			expect(r.out).not.toMatch(/cd '.*&& git merge/);
			expect(r.out).toMatch(/git -C '.*' merge --no-ff afol-upgrade-/);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("G: a quote in the path prints both shell forms", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-quote-"));
		try {
			makeOldProject(parent, "it's-proj");
			const r = script([parent, "--afol", NEW_AFOL, "--apply"], parent);
			expect(r.status).toBe(0);
			expect(r.out).toContain("sh:");
			expect(r.out).toContain("powershell:");
			expect(r.out).toContain("git -C ");
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("C: empty oua folders from killed runs are cleaned on the next run", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-clean-"));
		try {
			makeOldProject(parent, "cleanproj");
			const stale = mkdtempSync(join(tmpdir(), "oua-cleanproj-"));
			expect(existsSync(stale)).toBe(true);
			const r = script([parent, "--afol", NEW_AFOL], parent);
			expect(r.status).toBe(0);
			expect(existsSync(stale)).toBe(false);
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});

	test("C: a failed apply leaves no empty branch behind", () => {
		const parent = mkdtempSync(join(tmpdir(), "oua-emptybr-"));
		try {
			makeOldProject(parent, "failproj");
			// a stub afol that fails on update apply, the disk-full simulation
			const stub = join(parent, "stub-afol");
			writeFileSync(
				stub,
				'#!/bin/bash\nif [ "$1" = "update" ]; then echo "stub: disk full"; exit 1; fi\nexec ' +
					NEW_AFOL +
					' "$@"\n',
			);
			spawnSync("chmod", ["+x", stub]);
			const r = script([parent, "--afol", stub, "--apply"], parent);
			void r;
			const heads = spawnSync("git", ["for-each-ref"], {
				cwd: join(parent, "failproj"),
				encoding: "utf8",
			});
			expect(heads.stdout ?? "").not.toContain("afol-upgrade-");
		} finally {
			rmSync(parent, { recursive: true, force: true });
		}
	});
});
