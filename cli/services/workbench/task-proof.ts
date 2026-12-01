import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { toPosixPath } from "../../core/file-paths";
import { proofDigest } from "../artifacts/proof-bytes";
import { readBoundedSourceFile } from "../io/safe-source";
import { parseCanonicalStateBoardTasks } from "../local-state/workbench-index";
import { resolveProjectPath } from "../project/root";
import { loadEvidenceEntries, sessionPaths } from "./session-reader";

const limits = {
	maxBytes: 4 * 1024 * 1024,
	maxLines: 40_000,
	maxCandidates: 40_000,
};

/** Report present bytes independently of the historical task decision. */
export function inspectTaskProof(root: string, session: string, task: string) {
	const live = sessionPaths(root, session);
	const archived = !existsSync(live.sessionDir);
	const paths = archived ? sessionPaths(root, session, "archived") : live;
	const board = readBoundedSourceFile(paths.taskPath, "task board", limits);
	if (!board) throw new Error("Session task document unavailable");
	const row = parseCanonicalStateBoardTasks(
		session,
		paths.taskPath,
		board,
	).tasks.find((t) => t.task_id === task);
	if (!row) throw new Error("Task is missing from the State Board");
	const ledger = loadEvidenceEntries(paths.evidencePath, limits);
	const artifacts = ledger
		.filter((e) => e.task_id === task && e.artifact)
		.reverse();
	const proofs = artifacts.slice(0, 5).map((entry) => {
		const original = (entry.artifact ?? "").replaceAll("\\", "/");
		const prefix = `${toPosixPath(relative(root, live.sessionDir))}/`;
		const path =
			archived && original.startsWith(prefix)
				? join(relative(root, paths.sessionDir), original.slice(prefix.length))
				: original;
		const resolved = resolveProjectPath(root, path);
		let availability: string;
		if (!resolved.ok) availability = "unavailable";
		else if (!existsSync(resolved.value.path)) availability = "missing";
		else if (!entry.artifact_sha256) availability = "digest_unknown";
		else {
			try {
				availability =
					proofDigest(resolved.value.path) === entry.artifact_sha256
						? "verified"
						: "changed";
			} catch {
				availability = "unavailable";
			}
		}
		return { evidence_id: entry.id, path, availability };
	});
	return {
		session,
		task,
		historical_state: row.state,
		proofs,
		omitted: artifacts.length - proofs.length,
	};
}
