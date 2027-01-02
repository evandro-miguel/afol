import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readTaskRows } from "./lifecycle";
import { loadEvidenceEntries, sessionPaths } from "./session-reader";
import {
	compareStartSnapshot,
	START_SNAPSHOT_FILE,
	type StartSnapshot,
} from "./start-snapshot";

export type DiscardEligibility =
	| { eligible: true }
	| { eligible: false; findings: string[] };

/**
 * A session is discardable only when no work happened in it: no task done,
 * no passing evidence, and no project file changed since it started.
 */
export function checkDiscardEligible(
	root: string,
	session: string,
): DiscardEligibility {
	const paths = sessionPaths(root, session);
	const findings: string[] = [];
	const rows = readTaskRows(paths.taskPath);
	const doneRows = rows.filter((row) => row.state === "done");
	for (const row of doneRows) {
		findings.push(`task ${row.taskId} is done`);
	}
	let passing = 0;
	try {
		for (const entry of loadEvidenceEntries(paths.evidencePath)) {
			if (entry.result === "passed") passing += 1;
		}
	} catch {
		// no evidence file means no evidence
	}
	if (passing > 0) {
		findings.push(
			`${passing} passing evidence ent${passing === 1 ? "ry" : "ies"}`,
		);
	}
	const snapshotPath = join(paths.sessionDir, START_SNAPSHOT_FILE);
	if (!existsSync(snapshotPath)) {
		findings.push(
			"no start snapshot (session predates snapshots) — close it normally",
		);
	} else {
		try {
			const snapshot = JSON.parse(
				readFileSync(snapshotPath, "utf8"),
			) as StartSnapshot;
			const drift = compareStartSnapshot(root, snapshot);
			if (drift.drifted) findings.push(...drift.findings);
		} catch {
			findings.push("start snapshot unreadable — close it normally");
		}
	}
	if (findings.length > 0) return { eligible: false, findings };
	return { eligible: true };
}
