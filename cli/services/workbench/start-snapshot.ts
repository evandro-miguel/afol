import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";

export const START_SNAPSHOT_FILE = ".start-snapshot.json";
const SCAN_FILE_CAP = 5000;
const SKIP_DIRS = new Set([".git", "node_modules"]);

/** Paths AFOL itself writes while a session lives. Everything else inside
 * .afol (adm, skills, memory, owner files) counts as work when changed. */
const AFOL_OWNED_PREFIXES = [
	".afol/wb/",
	".afol/data/",
	".afol/state/",
	".afol/tmp/",
];

/** Each entry: [size, ctimeMs] for a regular file, or [0, ctimeMs, target]
 * for a symlink. Symlinks are recorded as links (lstat + readlink), never
 * followed: the target string is part of the comparison, so a retargeted
 * link is drift even when both targets exist. */
export type StartSnapshot = {
	head: string | null;
	capped: boolean;
	files: Record<string, [size: number, ctimeMs: number, linkTarget?: string]>;
};

function isAfolOwned(rel: string): boolean {
	return AFOL_OWNED_PREFIXES.some((p) => rel.startsWith(p));
}

function headCommit(root: string): string | null {
	try {
		const result = spawnSync("git", ["rev-parse", "HEAD"], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const head = (result.stdout ?? "").trim();
		return result.status === 0 && head ? head : null;
	} catch {
		return null;
	}
}

function scanProjectFiles(root: string): {
	files: StartSnapshot["files"];
	capped: boolean;
} {
	const files: StartSnapshot["files"] = {};
	let scanned = 0;
	let capped = false;
	const walk = (dir: string): void => {
		if (capped) return;
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (capped) return;
			if (SKIP_DIRS.has(entry.name)) continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(path);
				continue;
			}
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			scanned += 1;
			if (scanned > SCAN_FILE_CAP) {
				capped = true;
				return;
			}
			try {
				const stat = lstatSync(path);
				const rel = path.slice(root.length + 1).replaceAll("\\", "/");
				if (entry.isSymbolicLink()) {
					files[rel] = [0, stat.ctimeMs, readlinkSync(path)];
				} else {
					files[rel] = [stat.size, stat.ctimeMs];
				}
			} catch {
				// unreadable at scan time; treated as absent
			}
		}
	};
	walk(root);
	return { files, capped };
}

/** Capture the project state at session start. Cost matters: this runs on
 * every `afol new`; keep it to one walk plus one git call. */
export function captureStartSnapshot(root: string): StartSnapshot {
	const { files, capped } = scanProjectFiles(root);
	return { head: headCommit(root), capped, files };
}

export type SnapshotDrift =
	| { drifted: false }
	| { drifted: true; findings: string[] };

/** Compare the current project against a start snapshot. AFOL-owned paths
 * (session dirs, events, indexes, state, tmp) are invisible; everything else
 * counts, including owner content inside .afol. */
export function compareStartSnapshot(
	root: string,
	snapshot: StartSnapshot,
): SnapshotDrift {
	const findings: string[] = [];
	if (snapshot.capped) {
		findings.push(
			"project scan incomplete — emptiness unverified; close the session normally",
		);
		return { drifted: true, findings };
	}
	const head = headCommit(root);
	if (snapshot.head !== null && head !== snapshot.head) {
		findings.push("a commit was made since the session started");
	}
	const now = scanProjectFiles(root);
	if (now.capped) {
		findings.push(
			"project scan incomplete — emptiness unverified; close the session normally",
		);
		return { drifted: true, findings };
	}
	const missing: string[] = [];
	const changed: string[] = [];
	for (const [rel, [size, ctime, target]] of Object.entries(snapshot.files)) {
		if (isAfolOwned(rel)) continue;
		const current = now.files[rel];
		if (!current) {
			missing.push(rel);
		} else if (
			current[0] !== size ||
			current[1] !== ctime ||
			current[2] !== target
		) {
			changed.push(rel);
		}
	}
	const added: string[] = [];
	for (const rel of Object.keys(now.files)) {
		if (isAfolOwned(rel)) continue;
		if (!(rel in snapshot.files)) added.push(rel);
	}
	const describe = (label: string, list: string[]): void => {
		if (list.length === 0) return;
		const shown = list.slice(0, 3).join(", ");
		const more = list.length > 3 ? ` and ${list.length - 3} more` : "";
		findings.push(`${list.length} ${label}: ${shown}${more}`);
	};
	describe("project file(s) changed since start", changed);
	describe("project file(s) deleted since start", missing);
	describe("project file(s) created since start", added);
	if (findings.length > 0) return { drifted: true, findings };
	return { drifted: false };
}
