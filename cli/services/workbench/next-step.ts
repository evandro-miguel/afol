/**
 * Shared "next command" guidance for refused workbench commands.
 *
 * One helper builds the pasteable next-step line so start, done, evidence,
 * close, st, new and update apply all speak the same way: real session ids
 * and real open task ids of this project, never placeholders when the value
 * is known.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveProjectPaths } from "../project/paths";
import { sessionPaths } from "./session-reader";
import { parseStateBoardTaskRow } from "./state-board";

/** Live session ids of this project, newest directory entries first. */
export function listLiveSessions(root: string): string[] {
	try {
		const wbDir = resolveProjectPaths(root).abs.wbDir;
		if (!existsSync(wbDir)) {
			return [];
		}
		return readdirSync(wbDir, { withFileTypes: true })
			.filter(
				(entry) =>
					entry.isDirectory() &&
					existsSync(join(wbDir, entry.name, `${entry.name}_plan_01.md`)) &&
					!existsSync(join(wbDir, entry.name, `${entry.name}_report_01.md`)),
			)
			.map((entry) => entry.name)
			.slice(0, 5);
	} catch {
		return [];
	}
}

export type TaskRef = {
	taskId: string;
	title: string;
	state: string;
};

const MAX_LISTED_TASKS = 5;

function readPlanTitles(planPath: string): Map<string, string> {
	const titles = new Map<string, string>();
	if (!existsSync(planPath)) {
		return titles;
	}
	for (const line of readFileSync(planPath, "utf8").split(/\r?\n/)) {
		const match = line.match(/\b(T-\d{2,3})\b[:\s)–—-]+\s*(.+)$/);
		if (match?.[1] && match[2]) {
			const title = match[2]
				.replace(/[[\]`*_]/g, "")
				.trim()
				.slice(0, 60);
			if (title && !titles.has(match[1])) {
				titles.set(match[1], title);
			}
		}
	}
	return titles;
}

/** Open (pending or in-progress) tasks of a session, read-only. */
export function listOpenTasks(root: string, session: string): TaskRef[] {
	if (!session) {
		return [];
	}
	const paths = sessionPaths(root, session);
	if (!existsSync(paths.taskPath)) {
		return [];
	}
	const titles = readPlanTitles(paths.planPath);
	const rows: TaskRef[] = [];
	for (const line of readFileSync(paths.taskPath, "utf8").split(/\r?\n/)) {
		const row = parseStateBoardTaskRow(line);
		if (!row) continue;
		if (row.state === "pending" || row.state === "in_progress") {
			rows.push({
				taskId: row.taskId,
				title: titles.get(row.taskId) ?? row.notes ?? "",
				state: row.state,
			});
		}
	}
	return rows;
}

/** Tasks currently started (in_progress) in a session. */
export function listStartedTasks(root: string, session: string): TaskRef[] {
	return listOpenTasks(root, session).filter(
		(row) => row.state === "in_progress",
	);
}

function quoteArg(value: string): string {
	if (/^[A-Za-z0-9_./-]+$/.test(value)) {
		return value;
	}
	return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * One pasteable command line plus, when several tasks are open, a compact
 * list of up to five task ids with their titles.
 */
export function buildNextStepLines(
	root: string,
	input: {
		command: string;
		session?: string;
		includeTaskId?: boolean;
		tail?: string;
	},
): string[] {
	const lines: string[] = [];
	const session = input.session ?? "";
	const parts = ["afol", input.command];
	if (session) {
		parts.push("--session", quoteArg(session));
	}
	const allTasks = session ? listOpenTasks(root, session) : [];
	// the suggested command must fit the task state: start needs a pending
	// task, done/evidence/close need a started one; never suggest starting an
	// already-started task or finishing a pending one.
	const startish = input.command === "start" || input.command === "st";
	const fitting = startish
		? allTasks.filter((row) => row.state === "pending")
		: input.command === "done" ||
				input.command === "d" ||
				input.command === "evidence" ||
				input.command === "e"
			? allTasks.filter((row) => row.state === "in_progress")
			: allTasks;
	const tasks = fitting.length > 0 ? fitting : allTasks;
	if (startish && fitting.length === 0 && allTasks.length > 0) {
		// every open task is already started: the truthful next step is not
		// start again but finishing the started one.
		const started =
			allTasks.find((row) => row.state === "in_progress") ?? allTasks[0];
		if (started && session) {
			lines.push(
				`next: afol done -S ${session} -T ${started.taskId} -x "<put your real verification command here>"`,
			);
			lines.push(
				`${started.taskId} is already in progress — do not run start again; continue the work.`,
			);
			return lines;
		}
	}
	const single = tasks.length === 1 ? tasks[0] : null;
	if (input.includeTaskId !== false) {
		if (single) {
			parts.push("--task-id", single.taskId);
		} else if (tasks.length === 0) {
			parts.push("--task-id", "T-xx");
		} else {
			parts.push("--task-id", tasks[0]?.taskId ?? "T-xx");
		}
	}
	if (input.tail) {
		parts.push(input.tail);
	}
	lines.push(`next: ${parts.join(" ")}`);
	if (tasks.length > 1) {
		const listed = tasks.slice(0, MAX_LISTED_TASKS);
		const labels = listed
			.map((row) => `${row.taskId} (${row.title || "untitled"})`)
			.join("; ");
		const more =
			tasks.length > MAX_LISTED_TASKS
				? `; +${tasks.length - MAX_LISTED_TASKS} more`
				: "";
		lines.push(`open tasks: ${labels}${more}`);
	}
	return lines;
}

export function formatNextStep(
	root: string,
	input: Parameters<typeof buildNextStepLines>[1],
): string {
	return buildNextStepLines(root, input).join("\n");
}

/** Levenshtein distance, small inputs only. */
function editDistance(a: string, b: string): number {
	const rows = a.length + 1;
	const cols = b.length + 1;
	const grid: number[] = new Array(rows * cols).fill(0);
	for (let i = 0; i < rows; i += 1) grid[i * cols] = i;
	for (let j = 0; j < cols; j += 1) grid[j] = j;
	for (let i = 1; i < rows; i += 1) {
		for (let j = 1; j < cols; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			grid[i * cols + j] = Math.min(
				(grid[(i - 1) * cols + j] ?? 0) + 1,
				(grid[i * cols + j - 1] ?? 0) + 1,
				(grid[(i - 1) * cols + j - 1] ?? 0) + cost,
			);
		}
	}
	return grid[rows * cols - 1] ?? 0;
}

/**
 * Closest valid flag for an unknown one, or "" when nothing is close.
 * "Close" means within a small edit distance scaled by length, so a totally
 * unrelated invention like --unbound for `new` says nothing.
 */
export function closestFlag(input: string, valid: readonly string[]): string {
	const token = input.replace(/^--?/, "").toLowerCase();
	if (!token) {
		return "";
	}
	let best = "";
	let bestScore = Number.POSITIVE_INFINITY;
	for (const candidate of valid) {
		const name = candidate.replace(/^--?/, "").toLowerCase();
		if (!name) continue;
		const distance = editDistance(token, name);
		const tolerance = Math.max(1, Math.floor(name.length / 3));
		// also accept prefix relationships (e.g. --notes vs --note)
		const prefix =
			token.startsWith(name) || name.startsWith(token)
				? Math.abs(token.length - name.length)
				: distance;
		const score = Math.min(distance, prefix);
		if (score <= tolerance && score < bestScore) {
			bestScore = score;
			best = candidate;
		}
	}
	return best;
}

/** All task rows of a session regardless of state, read-only. */
export function listAllTaskRows(root: string, session: string): TaskRef[] {
	if (!session) {
		return [];
	}
	const paths = sessionPaths(root, session);
	if (!existsSync(paths.taskPath)) {
		return [];
	}
	const rows: TaskRef[] = [];
	for (const line of readFileSync(paths.taskPath, "utf8").split(/\r?\n/)) {
		const row = parseStateBoardTaskRow(line);
		if (row) {
			rows.push({
				taskId: row.taskId,
				title: row.notes ?? "",
				state: row.state,
			});
		}
	}
	return rows;
}

/**
 * The canonical done template: a marked template, never pasteable as-is.
 * The placeholder is said in words so nobody mistakes it for a real command.
 */
export function doneVerificationTemplate(
	session: string,
	taskId: string,
): string {
	return `afol done -S ${session} -T ${taskId} -x "<put your real verification command here>"`;
}
