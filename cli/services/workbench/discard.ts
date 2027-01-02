import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { readTaskRows } from "./lifecycle";
import { loadEvidenceEntries, sessionPaths } from "./session-reader";

const SKIP_DIRS = new Set([".git", ".afol", "node_modules"]);
const SCAN_FILE_CAP = 5000;

export type DiscardEligibility =
	| { eligible: true }
	| { eligible: false; findings: string[] };

function changedProjectFiles(root: string, sinceMs: number): string[] {
	const changed: string[] = [];
	let scanned = 0;
	let capped = false;
	const walk = (dir: string): void => {
		if (capped) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (capped) return;
			if (entry.name.startsWith(".git") && entry.name === ".git") continue;
			if (SKIP_DIRS.has(entry.name)) continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(path);
				continue;
			}
			if (!entry.isFile()) continue;
			scanned += 1;
			if (scanned > SCAN_FILE_CAP) {
				capped = true;
				return;
			}
			try {
				const stat = statSync(path);
				if (stat.mtimeMs > sinceMs) {
					changed.push(path.slice(root.length + 1).replaceAll("\\", "/"));
				}
			} catch {
				// unreadable files are not proof of work
			}
		}
	};
	walk(root);
	if (capped) {
		changed.push(
			`(scan stopped at ${SCAN_FILE_CAP} files — emptiness unverified)`,
		);
	}
	return changed;
}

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
	let evidenceCount = 0;
	try {
		for (const entry of loadEvidenceEntries(paths.evidencePath)) {
			evidenceCount += 1;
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
	let startedMs = 0;
	try {
		startedMs = statSync(paths.sessionDir).birthtimeMs;
	} catch {
		startedMs = 0;
	}
	if (startedMs > 0) {
		const changed = changedProjectFiles(root, startedMs);
		const scanNote = changed.find((c) => c.startsWith("(scan stopped"));
		const real = changed.filter((c) => !c.startsWith("(scan stopped"));
		if (scanNote) {
			findings.push("project scan incomplete — emptiness unverified");
		} else if (real.length > 0) {
			const shown = real.slice(0, 3).join(", ");
			const more = real.length > 3 ? ` and ${real.length - 3} more` : "";
			findings.push(
				`${real.length} project file(s) changed since start: ${shown}${more}`,
			);
		}
	}
	if (findings.length > 0) return { eligible: false, findings };
	return { eligible: true };
}
