import { spawnSync } from "node:child_process";

export const DONE_CLOSE_COMMIT_HINT =
	"after the last edit: afol c, then one commit with code and .afol together";

export function closeCommitHintLine(changedFiles: number): string {
	return `close changed ${changedFiles} tracked files; make one commit with code and .afol together`;
}

export function countCloseChangedTrackedFiles(root: string): number | null {
	const status = spawnSync(
		"git",
		[
			"-C",
			root,
			"status",
			"--porcelain",
			"-z",
			"--untracked-files=all",
			"--",
			".afol",
		],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
	);
	if (status.status !== 0 || typeof status.stdout !== "string") return null;
	let tracked = 0;
	for (const entry of status.stdout.split("\0")) {
		if (entry.length < 4) continue;
		if (entry.slice(0, 2) !== "??") tracked += 1;
	}
	return tracked === 0 ? null : tracked;
}

export const CLOSE_NO_COMMIT_FRESHNESS_LINE =
	"evidence freshness unverifiable: no commit yet; changes after the proof can't be checked until the first commit";

export function hasAnyCommit(root: string): boolean {
	const head = spawnSync("git", ["-C", root, "rev-parse", "--verify", "HEAD"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	return head.status === 0;
}

/** True only inside a git worktree whose first commit does not exist yet. */
export function isUnbornGitRepo(root: string): boolean {
	const inside = spawnSync(
		"git",
		["-C", root, "rev-parse", "--is-inside-work-tree"],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
	);
	if (inside.status !== 0) return false;
	return !hasAnyCommit(root);
}
