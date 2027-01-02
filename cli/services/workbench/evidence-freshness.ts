import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { boundedSpawn } from "../../core/subprocess";
import type { EvidenceEntry } from "./types";
import {
	completionPolicyFromNotes,
	evidenceCompletionAuthorization,
} from "./verify";

export type TaskEvidenceFreshness = {
	task_id: string;
	status: "fresh" | "stale" | "unknown";
	reason?: string;
	warning?: string;
};

const GIT_TIMEOUT_MS = 5_000;
const MAX_CANDIDATES = 500;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const STATUS_ARGS =
	"status --porcelain=v1 -z --no-renames --untracked-files=all -- .".split(" ");

function git(root: string, args: string[], input?: string) {
	const result = boundedSpawn("git", ["--no-optional-locks", ...args], {
		cwd: root,
		timeoutMs: GIT_TIMEOUT_MS,
		maxBuffer: 4 * 1024 * 1024,
		input,
	});
	return result.ok ? result.stdout : null;
}

function repoPrefix(root: string): string | null {
	return git(root, ["rev-parse", "--show-prefix"])?.trim() ?? null;
}

function pathList(
	root: string,
	args: string[],
	prefix: string,
	status = false,
): string[] | null {
	const output = git(root, args);
	if (output === null) return null;
	return output.split("\0").flatMap((entry) => {
		if (status && entry.length < 4) return [];
		const raw = status ? entry.slice(3) : entry;
		if (!raw || (prefix && !raw.startsWith(prefix))) return [];
		return [raw.slice(prefix.length).replaceAll("\\", "/")];
	});
}

function statusPaths(root: string, prefix: string): string[] | null {
	return pathList(root, STATUS_ARGS, prefix, true);
}

function changedSince(
	root: string,
	head: string,
	prefix: string,
): string[] | null {
	return pathList(
		root,
		["diff", "--name-only", "-z", head, "HEAD", "--", "."],
		prefix,
	);
}

function validHash(output: string | null): string | null {
	const hash = output?.trim().toLowerCase() ?? "";
	return COMMIT_RE.test(hash) ? hash : null;
}

function statPath(root: string, path: string) {
	try {
		return lstatSync(join(root, path));
	} catch {
		return null;
	}
}

function hashObject(root: string, path: string): string | null {
	try {
		const stat = statPath(root, path);
		if (!stat) return null;
		const link = stat.isSymbolicLink()
			? readlinkSync(join(root, path))
			: undefined;
		return validHash(
			git(
				root,
				link === undefined
					? ["hash-object", "--", path]
					: ["hash-object", "--stdin"],
				link,
			),
		);
	} catch {
		return null;
	}
}

function countable(path: string): boolean {
	return !/^\.(?:afol|agents)\//.test(path) && !path.endsWith(".md");
}

export function captureEvidenceWorktree(
	root: string,
): NonNullable<EvidenceEntry["worktree"]> | undefined {
	const head = validHash(git(root, ["rev-parse", "--verify", "HEAD"]));
	if (!head) return undefined;
	const prefix = repoPrefix(root);
	const paths = prefix === null ? null : statusPaths(root, prefix);
	if (paths === null) return undefined;
	const dirty: Record<string, string | null> = {};
	for (const path of [...new Set(paths)].sort()) {
		dirty[path] = statPath(root, path) ? hashObject(root, path) : null;
	}
	return { head, dirty };
}

function unknown(taskId: string, reason: string): TaskEvidenceFreshness {
	return { task_id: taskId, status: "unknown", reason };
}

function warningLine(session: string, taskId: string, paths: string[]): string {
	const next = `afol evidence reverify -S ${session} -T ${taskId} -x "<your check>"`;
	const base = `evidence stale: task=${taskId} files=${paths.length} paths=`;
	const suffix = ` next=${next}`;
	const budget = Math.max(0, 240 - base.length - suffix.length);
	const shown = paths
		.slice(0, 3)
		.join(",")
		.replaceAll("\n", "?")
		.replaceAll("\r", "?");
	return `${base}${shown.slice(0, budget)}${suffix}`;
}

function evaluateEntry(
	root: string,
	session: string,
	taskId: string,
	entry: EvidenceEntry,
): TaskEvidenceFreshness {
	const snapshot = entry.worktree;
	if (!snapshot || !COMMIT_RE.test(snapshot.head)) {
		return unknown(taskId, "missing worktree snapshot");
	}
	const prefix = repoPrefix(root);
	if (prefix === null) return unknown(taskId, "no git worktree is available");
	const changed = changedSince(root, snapshot.head, prefix);
	const nowDirty = statusPaths(root, prefix);
	if (!changed || !nowDirty) {
		return unknown(taskId, "proof head or git worktree state is unavailable");
	}
	const allCandidates = [
		...new Set([...changed, ...Object.keys(snapshot.dirty), ...nowDirty]),
	].sort();
	if (allCandidates.length > MAX_CANDIDATES) {
		return unknown(taskId, "more than 500 candidate paths");
	}
	const stale: string[] = [];
	for (const path of allCandidates.filter(countable)) {
		const then = Object.hasOwn(snapshot.dirty, path)
			? snapshot.dirty[path]
			: validHash(
					git(root, [
						"rev-parse",
						"--verify",
						`${snapshot.head}:${prefix}${path}`,
					]),
				);
		const exists = statPath(root, path) !== null;
		const now = exists ? hashObject(root, path) : null;
		if (exists && now === null) {
			return unknown(taskId, `current content is unavailable for ${path}`);
		}
		if (then !== now) stale.push(path);
	}
	if (stale.length === 0) return { task_id: taskId, status: "fresh" };
	return {
		task_id: taskId,
		status: "stale",
		warning: warningLine(session, taskId, stale),
	};
}

export function evaluateCloseEvidenceFreshness(
	root: string,
	session: string,
	taskRows: readonly {
		taskId: string;
		state: string;
		attempt: number;
		notes: string;
	}[],
	evidence: EvidenceEntry[],
): TaskEvidenceFreshness[] {
	return taskRows.flatMap((row) => {
		if (row.state !== "done") return [];
		const entries = evidence.filter(
			(entry) =>
				entry.task_id === row.taskId && (entry.attempt ?? 0) === row.attempt,
		);
		const authorization = evidenceCompletionAuthorization(
			entries,
			completionPolicyFromNotes(row.notes),
		);
		const authorizing = entries.find(
			(entry) => entry.id === authorization.evidenceId,
		);
		return authorizing
			? [evaluateEntry(root, session, row.taskId, authorizing)]
			: [];
	});
}

/**
 * Reuse gate for observed evidence: true only when every visible file is
 * byte-identical to the moment the check passed. Excludes only AFOL's own
 * .afol/ writes; git-ignored files are invisible by construction.
 */
export function evidenceWorktreeReusable(
	root: string,
	entry: EvidenceEntry,
): boolean {
	const snapshot = entry.worktree;
	if (!snapshot || !COMMIT_RE.test(snapshot.head)) return false;
	const prefix = repoPrefix(root);
	if (prefix === null) return false;
	const changed = changedSince(root, snapshot.head, prefix);
	const nowDirty = statusPaths(root, prefix);
	if (!changed || !nowDirty) return false;
	const allCandidates = [
		...new Set([...changed, ...Object.keys(snapshot.dirty), ...nowDirty]),
	].sort();
	if (allCandidates.length > MAX_CANDIDATES) return false;
	for (const path of allCandidates) {
		if (/^\.afol\//.test(path)) continue;
		const then = Object.hasOwn(snapshot.dirty, path)
			? snapshot.dirty[path]
			: validHash(
					git(root, [
						"rev-parse",
						"--verify",
						`${snapshot.head}:${prefix}${path}`,
					]),
				);
		const exists = statPath(root, path) !== null;
		const now = exists ? hashObject(root, path) : null;
		if (exists && now === null) return false;
		if (then !== now) return false;
	}
	return true;
}
