#!/usr/bin/env bun
/**
 * owner-upgrade-all <folder> [--apply] [--only a,b] [--afol path]
 *
 * Finds AFOL projects directly under <folder> and upgrades them with the
 * exact page lines, each inside a temporary git worktree on a branch
 * afol-upgrade-<short sha>. The owner's branch is never touched: rollback is
 * simply not merging the branch. Never pushes, never merges, never deletes a
 * branch.
 *
 * Without --apply: read-only, one line per project.
 */

import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

type Row = {
	name: string;
	path: string;
	status: "ready" | "skip" | "upgraded" | "needs-you" | "already-current";
	reason: string;
	seconds: number;
	mergeLine: string;
	discardLine: string;
};

function run(
	cmd: string,
	args: string[],
	cwd: string,
	timeoutMs = 120_000,
): { status: number; out: string } {
	const r = spawnSync(cmd, args, {
		cwd,
		encoding: "utf8",
		timeout: timeoutMs,
		env: { ...process.env, AFOL_TEST: process.env.AFOL_TEST ?? "" },
	});
	const spawnError = r.error ? `spawn failed: ${r.error.message}\n` : "";
	return {
		status: r.status ?? -1,
		out: `${spawnError}${r.stdout ?? ""}${r.stderr ?? ""}`,
	};
}

/**
 * Launch AFOL through the bun runtime and cli/main.ts, never through the
 * extensionless ./afol file: Windows cannot spawn extensionless files
 * (ENOENT) and CRLF checkouts break the bash wrapper. Falls back to the
 * direct path only when no cli/main.ts sits next to it.
 */
function afolLaunch(afol: string): { cmd: string; prefix: string[] } {
	const mainTs = join(afol, "..", "cli", "main.ts");
	if (existsSync(mainTs)) {
		return { cmd: process.execPath, prefix: [mainTs] };
	}
	return { cmd: afol, prefix: [] };
}

function runAfol(
	afol: string,
	args: string[],
	cwd: string,
	timeoutMs = 120_000,
): { status: number; out: string } {
	const launch = afolLaunch(afol);
	return run(launch.cmd, [...launch.prefix, ...args], cwd, timeoutMs);
}

function git(cwd: string, args: string[]): { status: number; out: string } {
	return run("git", args, cwd);
}

/** POSIX single-quote escaping; safe for spaces, accents and quotes. */
function shq(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** PowerShell single-quote escaping: single quotes are doubled. */
function psq(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * One git command line that needs no cd and no shell chaining, so it parses
 * in both POSIX shells and PowerShell 5.1. With a quote in the path the two
 * shells escape differently, so both forms are printed.
 */
function gitLine(dir: string, args: string): { both: string; extra: string } {
	if (!dir.includes("'")) {
		return { both: `git -C '${dir}' ${args}`, extra: "" };
	}
	return {
		both: `sh:         git -C ${shq(dir)} ${args}`,
		extra: `powershell: git -C ${psq(dir)} ${args}`,
	};
}

function lockPathFor(dir: string): string {
	const common = git(dir, ["rev-parse", "--git-common-dir"]).out.trim();
	const base = common
		? isAbsolute(common)
			? common
			: resolve(dir, common)
		: join(dir, ".git");
	return join(base, "afol-upgrade.lock");
}

function pidStartTime(pid: number): string {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
		return afterComm.split(" ")[19] ?? "";
	} catch {
		return "";
	}
}

function acquireLock(dir: string): {
	held: boolean;
	path: string;
	reason: string;
} {
	const path = lockPathFor(dir);
	const body = `pid=${process.pid} started=${pidStartTime(process.pid)}\n`;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			writeFileSync(path, body, { flag: "wx" });
			return { held: true, path, reason: "" };
		} catch {
			// exists: read and decide
		}
		let pid = 0;
		let started = "";
		try {
			const text = readFileSync(path, "utf8");
			pid = Number((text.match(/pid=(\d+)/) ?? [])[1] ?? 0);
			started = (text.match(/started=(\d+)/) ?? [])[1] ?? "";
		} catch {
			// unreadable: treat as live, refuse
		}
		const alive =
			pid > 0 && pidStartTime(pid) !== "" && pidStartTime(pid) === started;
		if (alive) {
			return {
				held: false,
				path,
				reason: "another upgrade is running here (pid " + pid + ")",
			};
		}
		// dead or stale: take over
		try {
			rmSync(path, { force: true });
		} catch {
			// retry loop handles
		}
	}
	return {
		held: false,
		path,
		reason: "another upgrade is running here",
	};
}

function releaseLock(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// best effort
	}
}

function isGitRepo(dir: string): boolean {
	return git(dir, ["rev-parse", "--is-inside-work-tree"]).out.includes("true");
}

function gitState(dir: string): {
	clean: boolean;
	merging: boolean;
	detached: boolean;
	head: string;
} {
	const porcelain = git(dir, ["status", "--porcelain"]).out.trim();
	const gitDirRaw =
		git(dir, ["rev-parse", "--git-dir"]).out.trim().split("\n")[0] ?? "";
	const gitDir = gitDirRaw.startsWith("/") ? gitDirRaw : join(dir, gitDirRaw);
	const merging =
		existsSync(join(gitDir, "MERGE_HEAD")) ||
		existsSync(join(gitDir, "REBASE_HEAD")) ||
		existsSync(join(gitDir, "rebase-merge")) ||
		existsSync(join(gitDir, "rebase-apply"));
	const branch = git(dir, ["branch", "--show-current"]).out.trim();
	const head = git(dir, ["rev-parse", "HEAD"]).out.trim().split("\n")[0] ?? "";
	return {
		clean: porcelain.length === 0,
		merging,
		detached: branch.length === 0,
		head,
	};
}

function usesAfol(dir: string): boolean {
	return (
		existsSync(join(dir, ".afol")) ||
		existsSync(join(dir, ".agents", "config.json"))
	);
}

function updateCheck(
	afol: string,
	cwd: string,
): { writes: number; conflicts: number; revision: string; ok: boolean } {
	const r = runAfol(afol, ["update", "check", "--json"], cwd);
	try {
		const line = (r.out.match(/^\{.*\}$/m) ?? [""])[0];
		const parsed = JSON.parse(line);
		const data = parsed.data ?? {};
		const changes = data.changes ?? {};
		const writes =
			(changes.create ?? 0) + (changes.update ?? 0) + (changes.remove ?? 0);
		return {
			writes,
			conflicts: changes.conflict ?? 0,
			revision: String(data.currentRevision ?? "?"),
			ok: parsed.ok === true,
		};
	} catch {
		return { writes: -1, conflicts: -1, revision: "?", ok: false };
	}
}

function strictFailures(afol: string, cwd: string): number {
	const r = runAfol(afol, ["validate", "project", "--strict", "--json"], cwd);
	try {
		const line = (r.out.match(/^\{.*\}$/m) ?? [""])[0];
		const parsed = JSON.parse(line);
		const checks = parsed.checks ?? parsed.data?.checks ?? [];
		return checks.filter((c: { ok?: boolean }) => !c.ok).length;
	} catch {
		return -1;
	}
}

function extractPasteBlock(output: string): string[] {
	const lines = output.split("\n");
	for (let i = 0; i < lines.length - 1; i += 1) {
		if (
			lines[i]?.trimStart().startsWith("cd '") &&
			lines[i + 1]?.trimStart().startsWith("python3 -c")
		) {
			return [lines[i]?.trim() ?? "", lines[i + 1]?.trim() ?? ""];
		}
	}
	return [];
}

/**
 * Remove a stale worktree no matter how it died: a kill mid-add can leave it
 * locked ("initializing") or half-registered. Plain remove, then unlock and
 * retry, then delete the path and the metadata entry and let prune forget it.
 */
function forceCleanupWorktree(dir: string, stale: string): void {
	if (git(dir, ["worktree", "remove", "--force", stale]).status === 0) {
		return;
	}
	git(dir, ["worktree", "unlock", stale]);
	if (git(dir, ["worktree", "remove", "--force", stale]).status === 0) {
		return;
	}
	rmSync(stale, { recursive: true, force: true });
	const gitDirRaw =
		git(dir, ["rev-parse", "--git-dir"]).out.trim().split("\n")[0] ?? "";
	const gitDir = gitDirRaw.startsWith("/") ? gitDirRaw : join(dir, gitDirRaw);
	const metaRoot = join(gitDir, "worktrees");
	if (existsSync(metaRoot)) {
		for (const entry of readdirSync(metaRoot)) {
			const metaDir = join(metaRoot, entry);
			try {
				const gitdirFile = join(metaDir, "gitdir");
				if (
					existsSync(gitdirFile) &&
					readFileSync(gitdirFile, "utf8").includes(stale)
				) {
					rmSync(metaDir, { recursive: true, force: true });
				}
			} catch {
				// best effort: prune below finishes what it can
			}
		}
	}
	git(dir, ["worktree", "prune"]);
}

function upgradeOne(name: string, dir: string, afol: string): Row {
	const started = Date.now();
	const base: Row = {
		name,
		path: dir,
		status: "skip",
		reason: "",
		seconds: 0,
		mergeLine: "",
		discardLine: "",
	};
	const finish = () => {
		base.seconds = Math.round((Date.now() - started) / 100) / 10;
		return base;
	};

	const state = gitState(dir);
	const short = state.head.slice(0, 8) || "unknown";
	const branch = `afol-upgrade-${short}`;
	const mergeCmd = gitLine(dir, `merge --no-ff ${branch}`);
	const discardCmd = gitLine(dir, `branch -D ${branch}`);
	base.mergeLine = mergeCmd.extra
		? `${mergeCmd.both} | ${mergeCmd.extra}`
		: mergeCmd.both;
	base.discardLine = discardCmd.extra
		? `${discardCmd.both} | ${discardCmd.extra}`
		: discardCmd.both;

	const lock = acquireLock(dir);
	if (!lock.held) {
		base.status = "skip";
		base.reason = lock.reason;
		return finish();
	}
	let createdBranch = false;
	let commitFinished = false;

	const workParent = mkdtempSync(
		join(tmpdir(), `oua-${name.replace(/[^A-Za-z0-9]/g, "_")}-`),
	);
	const worktree = join(workParent, "wt");

	try {
		// if a stale worktree from an interrupted run is registered, drop it
		const wtList = git(dir, ["worktree", "list", "--porcelain"]).out;
		for (const line of wtList.split("\n")) {
			if (line.startsWith("worktree ") && line.includes("oua-")) {
				const stale = line.slice("worktree ".length).trim();
				if (stale !== dir) {
					forceCleanupWorktree(dir, stale);
				}
			}
		}
		git(dir, ["worktree", "prune"]);

		// orphaned temp parents from killed runs: wt/.git points at metadata
		// inside this repo, and git creates that metadata before the checkout
		// writes wt/.git — so wt/.git without metadata means the registration
		// is already gone and the directory is litter.
		const sanitized = name.replace(/[^A-Za-z0-9]/g, "_");
		try {
			for (const entry of readdirSync(tmpdir())) {
				if (!entry.startsWith(`oua-${sanitized}-`)) continue;
				const orphan = join(tmpdir(), entry);
				const marker = join(orphan, "wt", ".git");
				try {
					if (!existsSync(marker)) continue;
					const target = readFileSync(marker, "utf8")
						.trim()
						.replace(/^gitdir:\s*/, "");
					if (existsSync(target)) continue;
					rmSync(orphan, { recursive: true, force: true });
				} catch {
					// best effort
				}
			}
		} catch {
			// best effort
		}

		const branchExists =
			git(dir, ["branch", "--list", branch]).out.trim().length > 0;
		if (branchExists) {
			// finished earlier or interrupted halfway: the branch can only be
			// reused if it sits exactly at HEAD (interrupted before the commit).
			const branchSha =
				git(dir, ["rev-parse", branch]).out.trim().split("\n")[0] ?? "";
			if (branchSha !== state.head) {
				base.status = "upgraded";
				base.reason = "upgrade branch already finished in an earlier run";
				return finish();
			}
		}

		const add = git(dir, [
			"worktree",
			"add",
			worktree,
			"-b",
			branch,
			state.head,
		]);
		if (add.status !== 0) {
			if (add.out.includes("already exists")) {
				// interrupted before commit: branch still at HEAD, force-add
				rmSync(worktree, { recursive: true, force: true });
				const retry = git(dir, [
					"worktree",
					"add",
					"--force",
					worktree,
					branch,
				]);
				if (retry.status !== 0) {
					base.status = "needs-you";
					base.reason = `worktree add failed: ${retry.out.trim().slice(0, 100)}`;
					return finish();
				}
			} else {
				base.status = "needs-you";
				base.reason = `worktree add failed: ${add.out.trim().slice(0, 100)}`;
				return finish();
			}
		}

		createdBranch = !branchExists;

		const strictBefore = strictFailures(afol, worktree);

		const created = run(
			afol,
			[
				"new",
				"upgrade",
				"-t",
				"T-01 Apply scaffold update",
				"--no-spec-required",
				"--reason",
				"upgrade",
			],
			worktree,
		);
		const sid = (created.out.match(/session created: (\S+)/) ?? [])[1] ?? "";
		if (!sid) {
			git(dir, ["worktree", "remove", "--force", worktree]);
			base.status = "needs-you";
			base.reason = "could not create the upgrade session";
			return finish();
		}
		runAfol(afol, ["st", "T-01", "--session", sid], worktree);

		let apply = run(
			afol,
			[
				"update",
				"apply",
				"--session",
				sid,
				"--task-id",
				"T-01",
				"--reason",
				"upgrade",
			],
			worktree,
			300_000,
		);

		if (apply.status === 4) {
			const block = extractPasteBlock(apply.out);
			if (block.length === 2) {
				run("bash", ["-c", `${block[0]} && ${block[1]}`], worktree);
				apply = run(
					afol,
					[
						"update",
						"apply",
						"--session",
						sid,
						"--task-id",
						"T-01",
						"--reason",
						"upgrade",
					],
					worktree,
					300_000,
				);
			}
		}

		const strictAfter = strictFailures(afol, worktree);
		const worse =
			strictBefore >= 0 && strictAfter >= 0 && strictAfter > strictBefore;

		if (apply.status !== 0 || worse) {
			git(dir, ["worktree", "remove", "--force", worktree]);
			git(dir, ["worktree", "prune"]);
			base.status = "needs-you";
			base.reason =
				apply.status !== 0
					? `apply ended with exit ${apply.status}; nothing was written to your branch`
					: `strict problems grew (${strictBefore} -> ${strictAfter}); nothing was written to your branch`;
			return finish();
		}

		// commit exactly what the upgrade wrote, inside the worktree only
		git(worktree, ["add", "-A"]);
		const diff = git(worktree, ["diff", "--cached", "--quiet"]);
		if (diff.status !== 0) {
			const commit = git(worktree, [
				"-c",
				"user.email=afol-upgrade@local",
				"-c",
				"user.name=afol-upgrade",
				"commit",
				"-qm",
				"afol upgrade",
			]);
			if (commit.status !== 0) {
				git(dir, ["worktree", "remove", "--force", worktree]);
				git(dir, ["worktree", "prune"]);
				base.status = "needs-you";
				base.reason =
					"the commit failed — a project git hook may have blocked it; nothing was written to your branch";
				return finish();
			}
		}
		commitFinished = true;
		git(dir, ["worktree", "remove", "--force", worktree]);
		git(dir, ["worktree", "prune"]);

		base.status = "upgraded";
		base.reason = `strict ${strictBefore} -> ${strictAfter}`;
		return finish();
	} finally {
		rmSync(workParent, { recursive: true, force: true });
		if (createdBranch && !commitFinished) {
			git(dir, ["worktree", "prune"]);
			const tip =
				git(dir, ["rev-parse", branch]).out.trim().split("\n")[0] ?? "";
			if (tip === state.head) {
				git(dir, ["branch", "-D", branch]);
			}
		}
		releaseLock(lock.path);
	}
}

function main(): number {
	const args = process.argv.slice(2);
	const positional: string[] = [];
	let apply = false;
	let only: string[] = [];
	let afol = process.env.AFOL_BIN ?? "";
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--apply") apply = true;
		else if (arg === "--only")
			(only = (args[i + 1] ?? "").split(",").filter(Boolean)), (i += 1);
		else if (arg === "--afol") (afol = args[i + 1] ?? ""), (i += 1);
		else if (arg && !arg.startsWith("-")) positional.push(arg);
	}
	const bunVersion = process.versions.bun ?? "0.0.0";
	const need = [1, 4, 5];
	const found = bunVersion.split(".").map((part) => Number(part) || 0);
	const tooOld =
		found[0] < need[0] ||
		(found[0] === need[0] && found[1] < need[1]) ||
		(found[0] === need[0] && found[1] === need[1] && (found[2] ?? 0) < need[2]);
	if (tooOld) {
		console.error(
			`bun ${bunVersion} is too old: afol needs bun ${need.join(".")} or newer. upgrade bun first, then rerun.`,
		);
		return 2;
	}
	const folder = resolve(positional[0] ?? "");
	if (!positional[0] || !existsSync(folder)) {
		console.error(
			"usage: owner-upgrade-all <folder> [--apply] [--only a,b] [--afol path]",
		);
		return 2;
	}
	if (!afol) {
		const home = process.env.HOME ?? "~";
		for (const candidate of [join(home, "afol-repo", "afol")]) {
			if (existsSync(candidate)) {
				afol = candidate;
				break;
			}
		}
		if (!afol) {
			const which = run("bash", ["-lc", "command -v afol"], folder);
			afol = which.out.trim().split("\n")[0] ?? "";
		}
	}
	if (!afol || !existsSync(afol)) {
		console.error(`afol binary not found; pass --afol <path>.`);
		return 2;
	}

	// empty oua-* temp folders left by killed runs are litter: sweep them once
	try {
		for (const entry of readdirSync(tmpdir())) {
			if (!entry.startsWith("oua-")) continue;
			const staleDir = join(tmpdir(), entry);
			try {
				if (readdirSync(staleDir).length === 0) {
					rmSync(staleDir, { recursive: true, force: true });
				}
			} catch {
				// best effort
			}
		}
	} catch {
		// best effort
	}
	const entries = readdirSync(folder, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	const rows: Row[] = [];
	for (const name of entries) {
		if (only.length > 0 && !only.includes(name)) continue;
		const dir = join(folder, name);
		const row: Row = {
			name,
			path: dir,
			status: "skip",
			reason: "",
			seconds: 0,
			mergeLine: "",
			discardLine: "",
		};
		if (!usesAfol(dir)) {
			continue; // not an AFOL project at all: not even worth a line
		}
		if (!isGitRepo(dir)) {
			row.reason = "not a git repo";
			rows.push(row);
			continue;
		}
		const state = gitState(dir);
		if (!state.clean) {
			row.reason = "uncommitted or untracked files — commit or clean first";
			rows.push(row);
			continue;
		}
		if (state.merging) {
			row.reason = "a merge or rebase is under way";
			rows.push(row);
			continue;
		}
		const check = updateCheck(afol, dir);
		const short = state.head.slice(0, 8);
		const mergeCmd = gitLine(dir, `merge --no-ff afol-upgrade-${short}`);
		const discardCmd = gitLine(dir, `branch -D afol-upgrade-${short}`);
		row.mergeLine = mergeCmd.extra
			? `${mergeCmd.both} | ${mergeCmd.extra}`
			: mergeCmd.both;
		row.discardLine = discardCmd.extra
			? `${discardCmd.both} | ${discardCmd.extra}`
			: discardCmd.both;
		const upgradeBranch = `afol-upgrade-${short}`;
		const branchSha =
			git(dir, ["rev-parse", "--verify", "-q", upgradeBranch])
				.out.trim()
				.split("\n")[0] ?? "";
		if (branchSha && branchSha !== state.head) {
			row.status = "upgraded";
			row.reason =
				"upgrade branch finished in an earlier run — merge or discard it";
			rows.push(row);
			continue;
		}
		if (check.writes === 0 && check.conflicts === 0) {
			row.status = "already-current";
			row.reason = `nothing to write (revision ${check.revision})`;
			rows.push(row);
			continue;
		}
		if (!check.ok) {
			row.status = "skip";
			row.reason = "update check failed to read the project";
			rows.push(row);
			continue;
		}
		row.status = "ready";
		row.reason =
			`${check.writes} write(s), ${check.conflicts} conflict(s), revision ${check.revision}` +
			(state.detached ? " — note: detached HEAD" : "");
		rows.push(row);
	}

	// dry run / planning lines
	for (const row of rows) {
		if (row.status === "ready") {
			console.log(`${row.name}: ready — ${row.reason}`);
		} else if (row.status === "already-current") {
			console.log(`${row.name}: already current — ${row.reason}`);
		} else if (row.status === "upgraded") {
			console.log(`${row.name}: upgraded earlier — ${row.reason}`);
		} else {
			console.log(`${row.name}: skip, because ${row.reason}`);
		}
	}
	const readyCount = rows.filter((row) => row.status === "ready").length;
	const planned = rows.filter((row) => row.status !== "skip").length;
	console.log(
		`${readyCount} ready, ${rows.length - planned} skipped of ${rows.length} AFOL project(s) in ${folder}`,
	);
	if (!apply) {
		console.log(
			"dry run — nothing written. Add --apply to upgrade the ready ones.",
		);
		return 0;
	}

	// apply phase
	const results: Row[] = [];
	for (const row of rows) {
		if (row.status === "already-current") {
			results.push(row);
			continue;
		}
		if (row.status !== "ready") {
			results.push(row);
			continue;
		}
		const result = upgradeOne(row.name, row.path, afol);
		results.push(result);
		console.log(
			`${result.name}: ${result.status} — ${result.reason} (${result.seconds}s)`,
		);
	}

	console.log("");
	console.log("| project | result | seconds | why |");
	console.log("| --- | --- | --- | --- |");
	for (const row of results) {
		console.log(
			`| ${row.name} | ${row.status} | ${row.seconds} | ${row.reason || "—"} |`,
		);
	}
	const upgraded = results.filter((row) => row.status === "upgraded");
	if (upgraded.length > 0) {
		console.log("");
		console.log(
			"note: upgrade commits run inside a git worktree, so your project's git hooks apply exactly as in a normal commit — a hook that blocks the commit marks the project needs-you instead.",
		);
		console.log("");
		console.log("for each finished project — merge it, or throw it away:");
		for (const row of upgraded) {
			console.log(`${row.name} merge:   ${row.mergeLine}`);
			console.log(`${row.name} discard: ${row.discardLine}`);
			console.log(
				`${row.name} undo after merge: cd ${shq(row.path)} && git revert -m 1 --no-edit HEAD`,
			);
		}
	}
	return 0;
}

process.exit(main());
