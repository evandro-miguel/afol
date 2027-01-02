import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

/**
 * Detects whether the files a verification command relies on were created or
 * changed during the task. This is a note, never a refusal: writing new tests
 * is normal work. Reads the task start time from the events ledger that
 * already records workbench.start_task; no second store is added.
 */

export type CheckChangedEntry = {
	path: string;
	kind: "new" | "changed";
};

const EVENTS_TAIL_BYTES = 512 * 1024;

function eventsPath(root: string): string {
	return join(root, ".afol", "data", "events", "events.jsonl");
}

/** Last start_task timestamp (ms) for this session+task, or null. */
export function taskStartTimeMs(
	root: string,
	session: string,
	taskId: string,
): number | null {
	try {
		const path = eventsPath(root);
		const stat = statSync(path);
		const size = stat.size;
		const start = Math.max(0, size - EVENTS_TAIL_BYTES);
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const fs = require("node:fs") as typeof import("node:fs");
		const fd = fs.openSync(path, "r");
		try {
			const length = size - start;
			const buffer = Buffer.alloc(length);
			fs.readSync(fd, buffer, 0, length, start);
			const text = buffer.toString("utf8");
			let found: number | null = null;
			for (const line of text.split("\n")) {
				if (!line.includes("workbench.start_task")) continue;
				try {
					const event = JSON.parse(line) as {
						type?: string;
						session?: string;
						taskId?: string;
						ts?: string;
					};
					if (
						event.type === "workbench.start_task" &&
						event.taskId === taskId &&
						(event.session === undefined || event.session === session)
					) {
						const ms = Date.parse(event.ts ?? "");
						if (!Number.isNaN(ms)) found = ms;
					}
				} catch {
					// partial or foreign line
				}
			}
			return found;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return null;
	}
}

const FILEISH_TOKEN = /^[^\s;&|<>(){}"']+$/;

// The check itself means scripts and test files — not every data file a
// check reads. `test -f notes.md` flagging the notes the agent just wrote
// would be noise on nearly every task.
const SCRIPT_OR_TEST_FILE =
	/\.(sh|bash|zsh|py|js|ts|mjs|cjs|rb|pl|ps1|cmd|bat)$/i;
const TESTISH_PATH = /(^|\/|\\)(tests?|spec|scripts?|checks?)(\/|\\)/i;
const TESTISH_NAME =
	/(test|spec|check|validate|verify)[^/\\]*\.[A-Za-z0-9]{1,6}$/i;

function isCheckFile(token: string): boolean {
	return (
		SCRIPT_OR_TEST_FILE.test(token) ||
		(TESTISH_PATH.test(token) && /\.[A-Za-z0-9]{1,6}$/.test(token)) ||
		TESTISH_NAME.test(token)
	);
}

function tokenToProjectFile(root: string, token: string): string | null {
	if (!FILEISH_TOKEN.test(token)) return null;
	if (!token.includes("/") && !/\.[A-Za-z0-9]{1,6}$/.test(token)) return null;
	if (!isCheckFile(token)) return null;
	const cleaned = token.replace(/\\ /g, " ");
	const full = isAbsolute(cleaned) ? cleaned : join(root, cleaned);
	try {
		if (existsSync(full) && statSync(full).isFile()) {
			const normalizedRoot = normalize(root);
			const normalizedFull = normalize(full);
			if (normalizedFull.startsWith(normalizedRoot)) {
				return normalizedFull.slice(normalizedRoot.length + 1);
			}
			return normalizedFull;
		}
	} catch {
		// ignore
	}
	return null;
}

// Interpreters and test runners: the file argument right after one of these
// is executed or interpreted as part of the check. A file merely named as
// data (test -f app.ts, grep x notes.md) is the work product, not the check.
const RUNNERS = new Set([
	"sh",
	"bash",
	"zsh",
	"dash",
	"python",
	"python3",
	"pytest",
	"node",
	"bun",
	"tsx",
	"ts-node",
	"deno",
	"ruby",
	"perl",
	"pwsh",
	"powershell",
	"cmd",
	"php",
	"lua",
	"rscript",
	"julia",
]);

/** Project files the check executes or interprets. */
export function commandFileTokens(root: string, command: string): string[] {
	const out = new Set<string>();
	const words = command.split(/\s+/).filter((w) => w.length > 0);
	let expectScript = false;
	for (let i = 0; i < words.length; i++) {
		const raw = words[i] ?? "";
		const base = raw.split("/").pop()?.split("\\").pop() ?? raw;
		if (i === 0) {
			// first word: a path that is itself the executed script
			if (!RUNNERS.has(base) && (raw.includes("/") || raw.includes("\\"))) {
				const hit = tokenToProjectFile(root, raw);
				if (hit) out.add(hit);
			}
			if (RUNNERS.has(base)) expectScript = true;
			continue;
		}
		if (expectScript) {
			// skip runner flags (and their values where obvious)
			if (raw.startsWith("-")) {
				if (raw === "-c" || raw === "-e") expectScript = false;
				continue;
			}
			const hit = tokenToProjectFile(root, raw);
			if (hit) out.add(hit);
			expectScript = false;
			continue;
		}
		// bare paths re-invoked later in pipelines still count when executed:
		// `./x.sh` in any position is an execution form
		if (raw.startsWith("./") || raw.startsWith(".\\")) {
			const hit = tokenToProjectFile(root, raw);
			if (hit) out.add(hit);
		}
	}
	return [...out];
}

const SCRIPT_REF =
	/(?:^|\s)(\.?\.?\/[\w./\\ -]+\.(?:py|js|ts|sh|rb|pl|ps1|cmd|bat)|[\w-]+\.(?:py|js|ts|sh|rb|pl|ps1|cmd|bat))/gm;

/** One level: project files a shell script itself names directly. */
export function scriptReferencedFiles(
	root: string,
	scriptRelPath: string,
): string[] {
	try {
		const full = join(root, scriptRelPath);
		const text = readFileSync(full, "utf8");
		if (text.length > 200_000) return [];
		const out = new Set<string>();
		for (const match of text.matchAll(SCRIPT_REF)) {
			const token = match[1];
			if (!token) continue;
			if (token === scriptRelPath) continue;
			const hit = tokenToProjectFile(root, token);
			if (hit && hit !== scriptRelPath) out.add(hit);
		}
		return [...out];
	} catch {
		return [];
	}
}

function isShellish(relPath: string): boolean {
	return /\.(sh|bash|zsh|cmd|bat|ps1)$/i.test(relPath);
}

/** Files among `paths` created or changed after `sinceMs`. */
export function filesChangedSince(
	root: string,
	paths: readonly string[],
	sinceMs: number,
): CheckChangedEntry[] {
	const out: CheckChangedEntry[] = [];
	for (const rel of paths) {
		try {
			const stat = statSync(join(root, rel));
			const mtime = stat.mtimeMs;
			const birth = stat.birthtimeMs;
			if (birth > sinceMs && birth > 0 && Math.abs(birth - mtime) < 2000) {
				out.push({ path: rel, kind: "new" });
			} else if (mtime > sinceMs) {
				// birthtime unreliable or genuinely modified after creation
				out.push({ path: rel, kind: birth > sinceMs ? "new" : "changed" });
			}
		} catch {
			// unreadable files are not evidence either way
		}
	}
	return out;
}

/**
 * Full detection for one verification command. Returns the changed/new files
 * the command depends on, or an empty array. Never throws.
 */
export function detectCheckChangedInTask(
	root: string,
	session: string,
	taskId: string,
	command: string,
): CheckChangedEntry[] {
	try {
		const since = taskStartTimeMs(root, session, taskId);
		if (!since) return [];
		const direct = commandFileTokens(root, command);
		if (direct.length === 0) return [];
		const all = new Set<string>(direct);
		for (const rel of direct) {
			if (!isShellish(rel)) continue;
			for (const inner of scriptReferencedFiles(root, rel)) {
				all.add(inner);
			}
		}
		return filesChangedSince(root, [...all], since);
	} catch {
		return [];
	}
}
