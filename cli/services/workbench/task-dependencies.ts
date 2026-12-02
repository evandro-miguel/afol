import { existsSync } from "node:fs";
import { atomicWriteText } from "../io/atomic";
import { readBoundedSourceFile } from "../io/safe-source";
import { withSessionLock } from "../io/session-lock";
import {
	type CanonicalStateBoardTaskRow,
	parseCanonicalStateBoardTasks,
} from "../local-state/workbench-index";
import { parseTaskLifecycleState } from "./session-lifecycle-state";
import { sessionPaths } from "./session-reader";
import { isTerminalTaskState } from "./types";

const TASK_ID_RE = /^T-\d{2,3}$/;
const DEPENDENCY_TOKEN_RE = /(?:^|\s)blocked_by=([^\s]*)/g;
const TASK_SOURCE_LIMITS = {
	maxBytes: 4 * 1024 * 1024,
	maxLines: 40_000,
	maxCandidates: 40_000,
};

type DependencyTask = {
	task_id: string;
	title: string;
	state: string;
	depends_on: string[];
	/** Declaration problem local to this task, e.g. an unreadable blocked_by. */
	problem: string | null;
};

export type SessionTaskBlocker = {
	task_id: string;
	state: string;
	reason: "abandoned" | "moved" | "not_done";
};

export type SessionReadinessTask = {
	task_id: string;
	title: string;
	state: string;
	depends_on: string[];
};

export type SessionBlockedTask = SessionReadinessTask & {
	reason: "dependencies" | "lifecycle" | "invalid_dependencies";
	blockers: SessionTaskBlocker[];
	problem?: string;
};

export type SessionReadiness = {
	session: string;
	startable: SessionReadinessTask[];
	resumable: SessionReadinessTask[];
	blocked: SessionBlockedTask[];
	terminal: SessionReadinessTask[];
	execution_gate: "not_assessed";
};

export type SetTaskDependenciesResult = {
	session: string;
	task_id: string;
	depends_on: string[];
	changed: boolean;
};

export type DependencyOperation = "start" | "resume" | "complete";

function parseDependencyIds(
	notes: string,
	taskId: string,
): { ids: string[]; problem: string | null } {
	const matches = [...notes.matchAll(DEPENDENCY_TOKEN_RE)];
	if (matches.length > 1) {
		return {
			ids: [],
			problem: `Task ${taskId} has multiple blocked_by declarations.`,
		};
	}
	const value = matches[0]?.[1];
	if (value === undefined) return { ids: [], problem: null };
	const ids = value.split(",");
	if (
		ids.some((id) => !TASK_ID_RE.test(id)) ||
		new Set(ids).size !== ids.length
	) {
		return {
			ids: [],
			problem: `Task ${taskId} has an invalid blocked_by declaration.`,
		};
	}
	return { ids, problem: null };
}

function readTasks(
	root: string,
	session: string,
): {
	path: string;
	content: string;
	lines: string[];
	tasks: CanonicalStateBoardTaskRow[];
	graph: Map<string, DependencyTask>;
} {
	const paths = sessionPaths(root, session);
	if (!existsSync(paths.sessionDir)) {
		throw new Error(`session not found: ${session}`);
	}
	if (!existsSync(paths.taskPath)) {
		throw new Error(`session task file not found: ${paths.taskPath}`);
	}
	const content = readBoundedSourceFile(
		paths.taskPath,
		"session task",
		TASK_SOURCE_LIMITS,
	);
	if (content === null) {
		throw new Error(`session task file not found: ${paths.taskPath}`);
	}
	// Malformed rows are skipped by the parser; they can only affect a task that
	// declares a dependency on an id without a readable row.
	const parsed = parseCanonicalStateBoardTasks(
		session,
		paths.taskPath,
		content,
	);
	const graph = new Map<string, DependencyTask>();
	const duplicates = new Set<string>();
	for (const task of parsed.tasks) {
		if (graph.has(task.task_id)) duplicates.add(task.task_id);
		const declared = parseDependencyIds(task.notes, task.task_id);
		graph.set(task.task_id, {
			task_id: task.task_id,
			state: task.state,
			title: task.notes
				.replace(
					/(?:^|\s)(?:attempt|blocked_by|reason|completion_policy)=[^\s]+/g,
					"",
				)
				.trim()
				.slice(0, 160),
			depends_on: declared.ids,
			problem: declared.problem,
		});
	}
	for (const taskId of duplicates) {
		const task = graph.get(taskId);
		if (task) {
			task.problem = `Duplicate task id ${taskId} in ${paths.taskPath}.`;
		}
	}
	return {
		path: paths.taskPath,
		content,
		lines: content.split(/\r?\n/),
		tasks: parsed.tasks,
		graph,
	};
}

/** Problems that make one task's own dependency declaration unusable. */
function declarationProblem(
	graph: ReadonlyMap<string, DependencyTask>,
	taskId: string,
): string | null {
	const task = graph.get(taskId);
	if (!task) return null;
	if (task.problem) return task.problem;
	for (const dependencyId of task.depends_on) {
		if (dependencyId === taskId) {
			return `Task ${taskId} cannot depend on itself.`;
		}
		if (!graph.has(dependencyId)) {
			return `Task ${taskId} depends on missing task ${dependencyId}.`;
		}
	}
	const cycle = cycleThrough(graph, taskId);
	return cycle ? `Task dependency cycle: ${cycle.join(" -> ")}.` : null;
}

/** A dependency path from taskId back to itself, if one exists. */
function cycleThrough(
	graph: ReadonlyMap<string, DependencyTask>,
	taskId: string,
): string[] | null {
	const visited = new Set<string>();
	const path: string[] = [taskId];
	const visit = (current: string): string[] | null => {
		for (const next of graph.get(current)?.depends_on ?? []) {
			if (next === taskId) return [...path, taskId];
			if (visited.has(next) || !graph.has(next)) continue;
			visited.add(next);
			path.push(next);
			const found = visit(next);
			if (found) return found;
			path.pop();
		}
		return null;
	};
	return visit(taskId);
}

function blockersFor(
	task: DependencyTask,
	graph: ReadonlyMap<string, DependencyTask>,
): SessionTaskBlocker[] {
	return task.depends_on.flatMap((dependencyId) => {
		const dependency = graph.get(dependencyId);
		if (!dependency || dependency.state === "done") return [];
		return [
			{
				task_id: dependency.task_id,
				state: dependency.state,
				reason:
					dependency.state === "abandoned"
						? "abandoned"
						: dependency.state === "moved"
							? "moved"
							: "not_done",
			},
		];
	});
}

function readinessFromGraph(
	session: string,
	graph: ReadonlyMap<string, DependencyTask>,
): SessionReadiness {
	const startable: SessionReadinessTask[] = [];
	const resumable: SessionReadinessTask[] = [];
	const blocked: SessionBlockedTask[] = [];
	const terminal: SessionReadinessTask[] = [];
	for (const task of graph.values()) {
		const entry = {
			task_id: task.task_id,
			title: task.title,
			state: task.state,
			depends_on: task.depends_on,
		};
		if (isTerminalTaskState(task.state)) {
			terminal.push(entry);
			continue;
		}
		const problem = declarationProblem(graph, task.task_id);
		if (problem) {
			blocked.push({
				...entry,
				reason: "invalid_dependencies",
				blockers: [],
				problem,
			});
			continue;
		}
		const blockers = blockersFor(task, graph);
		if (blockers.length > 0) {
			blocked.push({ ...entry, reason: "dependencies", blockers });
			continue;
		}
		if (task.state === "pending") {
			startable.push(entry);
			continue;
		}
		if (task.state === "in_progress" || task.state === "problem") {
			resumable.push(entry);
			continue;
		}
		blocked.push({ ...entry, reason: "lifecycle", blockers: [] });
	}
	return {
		session,
		startable,
		resumable,
		blocked,
		terminal,
		execution_gate: "not_assessed",
	};
}

export function readSessionReadiness(
	root: string,
	session: string,
): SessionReadiness {
	const { graph } = readTasks(root, session);
	return readinessFromGraph(session, graph);
}

function dependencyAction(session: string, taskId: string): string {
	return `Change the declaration with afol ss depends -S ${session} -T ${taskId} --depends-on <task-ids> or --clear-dependencies; list ready work with afol ss ready -S ${session}.`;
}

/** Refuse the operation when a selected task's own prerequisites are unmet. */
export function assertTaskDependenciesSatisfied(
	root: string,
	session: string,
	taskIds: readonly string[],
	operation: DependencyOperation = "start",
): void {
	withSessionLock(root, session, () => {
		const { graph } = readTasks(root, session);
		for (const taskId of taskIds) {
			const task = graph.get(taskId);
			if (!task) continue;
			const problem = declarationProblem(graph, taskId);
			if (problem) {
				throw new Error(
					`Cannot ${operation} task ${taskId}: ${problem} ${dependencyAction(session, taskId)}`,
				);
			}
			for (const blocker of blockersFor(task, graph)) {
				const status =
					blocker.reason === "abandoned"
						? "abandoned"
						: blocker.reason === "moved"
							? "moved"
							: `not done (currently ${blocker.state})`;
				throw new Error(
					`Cannot ${operation} task ${taskId}: prerequisite ${blocker.task_id} is ${status}. ${
						blocker.reason === "not_done"
							? `Finish ${blocker.task_id} first, or change the declaration with afol ss depends -S ${session} -T ${taskId} --depends-on <task-ids> or --clear-dependencies.`
							: dependencyAction(session, taskId)
					}`,
				);
			}
		}
	});
}

function replaceDependencyToken(
	notes: string,
	dependencies: readonly string[],
): string {
	const without = notes.replace(DEPENDENCY_TOKEN_RE, " ").trim();
	const retained = without.replace(/\s{2,}/g, " ");
	return dependencies.length === 0
		? retained
		: [retained, `blocked_by=${dependencies.join(",")}`]
				.filter(Boolean)
				.join(" ");
}

function escapeMarkdownPipes(value: string): string {
	return value.replace(
		/(\\*)\|/g,
		(_match, slashes: string) =>
			`${slashes}${slashes.length % 2 === 0 ? "\\" : ""}|`,
	);
}

function renderStateBoardRow(cells: readonly string[]): string {
	return `| ${cells.map(escapeMarkdownPipes).join(" | ")} |`;
}

export function setTaskDependencies(input: {
	root: string;
	session: string;
	taskId: string;
	dependencies: readonly string[];
}): SetTaskDependenciesResult {
	return withSessionLock(input.root, input.session, () => {
		if (!TASK_ID_RE.test(input.taskId)) {
			throw new Error(`Invalid task id ${JSON.stringify(input.taskId)}.`);
		}
		const dependencies = [...input.dependencies];
		if (
			dependencies.some((id) => !TASK_ID_RE.test(id)) ||
			new Set(dependencies).size !== dependencies.length
		) {
			throw new Error("Dependencies must be unique task ids such as T-02.");
		}
		if (dependencies.includes(input.taskId)) {
			throw new Error(`Task ${input.taskId} cannot depend on itself.`);
		}
		const snapshot = readTasks(input.root, input.session);
		const targets = snapshot.tasks.filter(
			(task) => task.task_id === input.taskId,
		);
		const target = targets[0];
		if (!target) throw new Error(`Task not found: ${input.taskId}`);
		if (targets.length > 1) {
			throw new Error(
				`Duplicate task id ${input.taskId} in ${snapshot.path}; give each row a unique id first.`,
			);
		}
		if (
			parseTaskLifecycleState(snapshot.content, snapshot.path, input.session)
				.kind !== "open"
		)
			throw new Error("Cannot modify dependencies of a closed session.");
		if (isTerminalTaskState(target.state))
			throw new Error("Cannot modify dependencies of a terminal task.");
		if (target.columns.notesColumn === null) {
			throw new Error(
				`State Board requires a Notes column to set task dependencies in ${snapshot.path}`,
			);
		}
		const nextGraph = new Map(snapshot.graph);
		const previous = nextGraph.get(input.taskId);
		if (!previous) throw new Error(`Task not found: ${input.taskId}`);
		nextGraph.set(input.taskId, {
			...previous,
			depends_on: dependencies,
			problem: null,
		});
		const problem = declarationProblem(nextGraph, input.taskId);
		if (problem) throw new Error(problem);
		const changed =
			previous.problem !== null ||
			previous.depends_on.length !== dependencies.length ||
			previous.depends_on.some((id, index) => id !== dependencies[index]);
		if (changed) {
			const currentContent = readBoundedSourceFile(
				snapshot.path,
				"session task",
				TASK_SOURCE_LIMITS,
			);
			if (currentContent !== snapshot.content) {
				throw new Error(
					`session task changed before dependency update: ${input.session}`,
				);
			}
			const nextNotes = replaceDependencyToken(target.notes, dependencies);
			const nextCells = target.cells.slice();
			nextCells[target.columns.notesColumn] = nextNotes;
			const rowIndex = target.line - 1;
			if (snapshot.lines[rowIndex] === undefined) {
				throw new Error(
					`Task ${input.taskId} has an invalid State Board line.`,
				);
			}
			snapshot.lines[rowIndex] = renderStateBoardRow(nextCells);
			const lineEnding = snapshot.content.includes("\r\n") ? "\r\n" : "\n";
			atomicWriteText(snapshot.path, snapshot.lines.join(lineEnding));
		}
		return {
			session: input.session,
			task_id: input.taskId,
			depends_on: dependencies,
			changed,
		};
	});
}
