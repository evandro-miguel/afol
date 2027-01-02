import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
	collectSessionIds,
	parseCanonicalStateBoardTasks,
} from "../local-state/workbench-index";
import { resolveProjectPaths } from "../project/paths";
import { loadProjectRoot, resolveProjectPath } from "../project/root";
import { parseTaskLifecycleState } from "./session-lifecycle-state";
import {
	readVerificationRunLedgerAtSessionPath,
	verificationRunRecordsAuthorize,
} from "./verification-runs";

const LEGACY_TASK_RE = /^\s*-\s\[( |\/|%|&|!|>|x)\]\s+(T-\d{2,3})\s+(.+?)\s*$/;
const OPEN_CHECKLIST_RE = /^\s*-\s\[( |\/|%|&|!)\]\s+(.+?)\s*$/;

const MARKER_TO_STATE: Record<string, string> = {
	" ": "pending",
	"/": "in_progress",
	"%": "implemented_untested",
	"&": "tested_needs_spec_validation",
	"!": "problem",
	">": "moved",
	x: "done",
};

const LEGACY_STATE_ALIASES: Record<string, string> = {
	blocked: "problem",
	completed: "done",
	ready_for_test: "implemented_untested",
	skipped: "moved",
	testing: "tested_needs_spec_validation",
};

const OPEN_STATES = new Set([
	"pending",
	"in_progress",
	"implemented_untested",
	"tested_needs_spec_validation",
	"problem",
]);
const SUCCESS_RESULTS = new Set([
	"pass",
	"passed",
	"success",
	"successful",
	"ok",
	"green",
	"valid",
	"resolved",
]);
const FAILURE_RESULT_RE =
	/\b(?:fail|failed|failure|error|fatal|blocked|exit code [1-9])\b/i;
const NOOP_EXECUTION_COMMANDS = new Set([
	"true",
	"/bin/true",
	"/usr/bin/true",
	":",
]);
const ENV_WRAPPERS = new Set(["env", "/usr/bin/env", "/bin/env"]);
const ENV_FLAGS_WITHOUT_ARGUMENT = new Set([
	"-i",
	"--ignore-environment",
	"-0",
	"--null",
]);
const ENV_FLAGS_WITH_ARGUMENT = new Set(["-C", "--chdir", "-u", "--unset"]);
const COMMAND_WRAPPERS = new Set(["command", "builtin"]);
const EXEC_WRAPPER = "exec";
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const EVAL_WRAPPER = "eval";
const SHELL_NOOP_EXEMPT = "-n";

type CountedTaskState =
	| "done"
	| "moved"
	| "pending"
	| "in_progress"
	| "implemented_untested"
	| "tested_needs_spec_validation"
	| "problem";

const RESULT_COUNT_KEY_BY_STATE = {
	done: "completed",
	moved: "moved",
	pending: "pending",
	in_progress: "inProgress",
	implemented_untested: "implementedUntested",
	tested_needs_spec_validation: "testedNeedsSpecValidation",
	problem: "problem",
} as const satisfies Record<CountedTaskState, keyof VerifyResult>;

export type VerifyTask = {
	id: string;
	description: string;
	state: string;
	file: string;
	line: number;
	completionPolicy: CompletionPolicy;
	attempt: number;
};

export type CompletionPolicy = "execution" | "artifact" | "waiver";

export type VerifyIssue = {
	type:
		| "missing_evidence"
		| "failed_evidence"
		| "invalid_evidence"
		| "invalid_task_state"
		| "open_checklist_item"
		| "missing_session"
		| "missing_tasks"
		| "duplicate_task_id";
	taskId?: string;
	file?: string;
	line?: number;
	message: string;
};

export function isBlockingVerifyIssue(issue: VerifyIssue): boolean {
	return issue.type !== "open_checklist_item";
}

export type VerifyResult = {
	sessionPath: string;
	strict: boolean;
	allCompleted: boolean;
	totalTasks: number;
	completed: number;
	moved: number;
	pending: number;
	inProgress: number;
	implementedUntested: number;
	testedNeedsSpecValidation: number;
	problem: number;
	taskFiles: string[];
	openTasks: VerifyTask[];
	issues: VerifyIssue[];
};

export type EvidenceVerificationEntry = {
	task_id?: unknown;
	taskId?: unknown;
	command?: unknown;
	result?: unknown;
	exit_code?: unknown;
	id?: unknown;
	provenance?: unknown;
	authorization_type?: unknown;
	artifact?: unknown;
	artifact_sha256?: unknown;
	waiver_reason?: unknown;
	approved_by?: unknown;
	attempt?: unknown;
	verification_run_id?: unknown;
	task_attempt?: unknown;
};

type EvidenceLedger = {
	byTask: Map<string, EvidenceVerificationEntry[]>;
	issues: VerifyIssue[];
};

function normalizeState(value: string): string {
	const state = value.trim().toLowerCase();
	return LEGACY_STATE_ALIASES[state] ?? state;
}

export function completionPolicyFromNotes(notes: string): CompletionPolicy {
	const match = notes.match(
		/(?:^|\s)completion_policy=(execution|artifact|waiver)(?:\s|$)/,
	);
	return (match?.[1] as CompletionPolicy | undefined) ?? "execution";
}

function attemptFromNotes(notes: string): number {
	const match = notes.match(/(?:^|\s)attempt=(\d+)(?=\s|$)/);
	return Number.parseInt(match?.[1] ?? "0", 10);
}

function emptyResult(sessionPath: string, strict: boolean): VerifyResult {
	return {
		sessionPath,
		strict,
		allCompleted: false,
		totalTasks: 0,
		completed: 0,
		moved: 0,
		pending: 0,
		inProgress: 0,
		implementedUntested: 0,
		testedNeedsSpecValidation: 0,
		problem: 0,
		taskFiles: [],
		openTasks: [],
		issues: [],
	};
}

function walkFiles(root: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const absolute = join(root, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "_archive") {
				continue;
			}
			files.push(...walkFiles(absolute));
			continue;
		}
		if (entry.isFile()) {
			files.push(absolute);
		}
	}
	return files;
}

function findTaskFiles(sessionPath: string): string[] {
	if (!existsSync(sessionPath)) {
		return [];
	}
	const absoluteSessionPath = resolve(sessionPath);
	return walkFiles(sessionPath)
		.filter((path) => {
			const relativePath = relative(absoluteSessionPath, path).replaceAll(
				"\\",
				"/",
			);
			if (
				relativePath.startsWith(".afol/tmp/") ||
				relativePath.startsWith("docs/templates/") ||
				relativePath.startsWith("src/project-template/docs/templates/") ||
				relativePath.startsWith("docs/lessons/entries/") ||
				relativePath.startsWith("src/project-template/docs/lessons/entries/") ||
				relativePath.includes("/references/templates/")
			) {
				return false;
			}
			const name = basename(path);
			return /_task_\d+\.md$/.test(name) || /^task.*\.md$/i.test(name);
		})
		.sort();
}

function resolveVerifyScopeRoot(sessionPath: string): string {
	const absoluteSessionPath = resolve(sessionPath);
	const project = loadProjectRoot(absoluteSessionPath);
	if (!project.ok || project.value.root !== absoluteSessionPath) {
		return absoluteSessionPath;
	}
	const wbRoot = resolveProjectPaths(absoluteSessionPath).abs.wbDir;
	return existsSync(wbRoot) ? wbRoot : absoluteSessionPath;
}

function parseTasks(content: string, file: string): VerifyTask[] {
	const tasks: VerifyTask[] = parseCanonicalStateBoardTasks(
		"",
		file,
		content,
	).tasks.map((task) => ({
		id: task.task_id,
		state: normalizeState(task.state),
		description: task.notes,
		file,
		line: task.line,
		completionPolicy: completionPolicyFromNotes(task.notes),
		attempt: attemptFromNotes(task.notes),
	}));
	const lines = content.split(/\r?\n/);
	let inCodeBlock = false;

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const trimmed = line.trim();
		const lineNumber = index + 1;

		if (trimmed.startsWith("```")) {
			inCodeBlock = !inCodeBlock;
			continue;
		}
		if (inCodeBlock) {
			continue;
		}
		const legacyMatch = line.match(LEGACY_TASK_RE);
		if (legacyMatch?.[1] && legacyMatch[2]) {
			tasks.push({
				id: legacyMatch[2],
				state: MARKER_TO_STATE[legacyMatch[1]] ?? "pending",
				description: legacyMatch[3] ?? "",
				file,
				line: lineNumber,
				completionPolicy: "execution",
				attempt: 0,
			});
		}
	}

	return tasks.sort((left, right) => left.line - right.line);
}

function findOpenChecklistItems(content: string, file: string): VerifyIssue[] {
	const issues: VerifyIssue[] = [];
	const lines = content.split(/\r?\n/);
	let inCodeBlock = false;

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const trimmed = line.trim();
		if (trimmed.startsWith("```")) {
			inCodeBlock = !inCodeBlock;
			continue;
		}
		if (inCodeBlock || LEGACY_TASK_RE.test(line)) {
			continue;
		}
		const checklistMatch = line.match(OPEN_CHECKLIST_RE);
		if (!checklistMatch?.[2]) {
			continue;
		}
		issues.push({
			type: "open_checklist_item",
			file,
			line: index + 1,
			message: `Open checklist item: ${checklistMatch[2].trim()}`,
		});
	}
	return issues;
}

function evidenceScopeFor(taskFile: string, sessionPath: string): string {
	let current = resolve(taskFile);
	const root = resolve(sessionPath);
	if (!existsSync(current) || !statSync(current).isDirectory()) {
		current = dirname(current);
	}
	while (current.startsWith(root)) {
		if (existsSync(join(current, ".evidence.jsonl"))) {
			return current;
		}
		if (current === root) {
			return root;
		}
		const parent = dirname(current);
		if (parent === current) {
			break;
		}
		current = parent;
	}
	return root;
}

function loadEvidence(scope: string): EvidenceLedger {
	const ledgerPath = join(scope, ".evidence.jsonl");
	const byTask = new Map<string, EvidenceVerificationEntry[]>();
	const issues: VerifyIssue[] = [];
	if (!existsSync(ledgerPath)) {
		return { byTask, issues };
	}
	const lines = readFileSync(ledgerPath, "utf8").split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		const trimmed = line.trim();
		if (!trimmed) {
			continue;
		}
		try {
			const entry = JSON.parse(trimmed) as EvidenceVerificationEntry;
			const taskId =
				typeof entry.task_id === "string" ? entry.task_id : entry.taskId;
			if (typeof taskId !== "string") {
				continue;
			}
			const entries = byTask.get(taskId) ?? [];
			entries.push(entry);
			byTask.set(taskId, entries);
		} catch (error) {
			issues.push({
				type: "invalid_evidence",
				file: ledgerPath,
				line: index + 1,
				message: `Invalid evidence JSONL line: ${(error as Error).message}`,
			});
		}
	}
	return { byTask, issues };
}

export function evidenceResultIsSuccess(result: unknown): boolean {
	return (
		typeof result === "string" &&
		SUCCESS_RESULTS.has(result.trim().toLowerCase())
	);
}

export function evidenceResultIsFailure(result: unknown): boolean {
	return typeof result === "string" && FAILURE_RESULT_RE.test(result);
}

function evidenceIsFailure(entry: EvidenceVerificationEntry): boolean {
	return (
		evidenceResultIsFailure(entry.result) ||
		(typeof entry.exit_code === "number" && entry.exit_code !== 0)
	);
}

function evidenceEntryIsSuccess(entry: EvidenceVerificationEntry): boolean {
	return (
		evidenceResultIsSuccess(entry.result) &&
		entry.provenance === "observed" &&
		entry.exit_code === 0 &&
		typeof entry.id === "string" &&
		entry.id.trim().length > 0
	);
}

function typedNonExecutionSuccessEvidence(
	entry: EvidenceVerificationEntry,
	policy: CompletionPolicy,
): boolean {
	if (!evidenceResultIsSuccess(entry.result) || typeof entry.id !== "string")
		return false;
	if (policy === "artifact") {
		return (
			entry.authorization_type === "artifact" &&
			typeof entry.artifact === "string" &&
			entry.artifact.length > 0 &&
			typeof entry.artifact_sha256 === "string" &&
			/^[a-f0-9]{64}$/.test(entry.artifact_sha256)
		);
	}
	return (
		policy === "waiver" &&
		entry.authorization_type === "waiver" &&
		typeof entry.waiver_reason === "string" &&
		entry.waiver_reason.trim().length > 0 &&
		typeof entry.approved_by === "string" &&
		entry.approved_by.trim().length > 0
	);
}

function hasRunnableSuccessEvidence(entry: EvidenceVerificationEntry): boolean {
	return (
		evidenceEntryIsSuccess(entry) &&
		typeof entry.command === "string" &&
		entry.command.trim().length > 0 &&
		!isNoopExecutionCommand(entry.command)
	);
}

/** A successful shell no-op is evidence of execution, not task verification. */
export function isNoopExecutionCommand(command: string): boolean {
	const segments = splitSimpleControlChain(stripShellComment(command));
	if (!segments) return true;
	return segments.every(isNoopExecutionSegment);
}

export type EvidenceStrength =
	| "environment_probe"
	| "existence_only"
	| "unclassified";

const ENVIRONMENT_PRINT_COMMANDS = new Set([
	"echo",
	"pwd",
	"uname",
	"whoami",
	"which",
]);
const VERSION_PROBE_ARGUMENTS = new Set(["--version", "-V", "version"]);
const EXISTENCE_TEST_FLAGS = new Set(["-e", "-f", "-s", "-d"]);
const EXISTENCE_METADATA_COMMANDS = new Set([
	"ls",
	"stat",
	"cat",
	"wc",
	"head",
	"tail",
	"less",
	"more",
	"nl",
	"od",
	"xxd",
	"file",
	"tree",
	"du",
	"sort",
	"uniq",
	"cut",
	"sha1sum",
	"sha256sum",
	"md5sum",
	"cksum",
]);
const PRINT_COMMANDS = new Set(["printf"]);
const GIT_SHOW_ONLY_SUBCOMMANDS = new Set([
	"status",
	"log",
	"show",
	"branch",
	"rev-parse",
	"remote",
	"ls-files",
]);

/** Classify only shapes that cannot verify task behavior; never claim strength. */
export function classifyEvidenceStrength(
	commands: readonly string[],
): EvidenceStrength {
	if (commands.length === 0) return "unclassified";
	let sawExistenceOnly = false;
	for (const command of commands) {
		const classification = classifyEvidenceCommand(command);
		if (classification === "unclassified") return "unclassified";
		if (classification === "existence_only") sawExistenceOnly = true;
	}
	return sawExistenceOnly ? "existence_only" : "environment_probe";
}

function classifyEvidenceCommand(command: string): EvidenceStrength {
	const segments = splitSimpleControlChain(stripShellComment(command));
	if (!segments) return "unclassified";
	let sawExistenceOnly = false;
	for (const segment of segments) {
		const classification = classifyEvidenceSegment(segment);
		if (classification === "unclassified") return "unclassified";
		if (classification === "existence_only") sawExistenceOnly = true;
	}
	return sawExistenceOnly ? "existence_only" : "environment_probe";
}

function commandBaseName(command: string): string {
	return command.split("/").at(-1) ?? command;
}

function classifyEvidenceSegment(command: string): EvidenceStrength {
	const normalized = command.trim();
	if (!normalized || /[()<>`$\n]/.test(normalized)) return "unclassified";
	const words = shellWords(normalized);
	if (!words || words.length === 0) return "unclassified";
	let index = 0;
	while (ENV_WRAPPERS.has(words[index] ?? "")) {
		const commandIndex = consumeEnvPrefix(words, index + 1);
		if (commandIndex === null) return "unclassified";
		index = commandIndex;
	}
	if (index >= words.length) {
		return ENV_WRAPPERS.has(words[0] ?? "")
			? "environment_probe"
			: "unclassified";
	}
	if (
		words[index] === "command" &&
		(words[index + 1] === "-v" || words[index + 1] === "-V")
	) {
		return "environment_probe";
	}
	while (
		COMMAND_WRAPPERS.has(words[index] ?? "") ||
		words[index] === EXEC_WRAPPER
	) {
		const commandIndex =
			words[index] === EXEC_WRAPPER
				? consumeExecPrefix(words, index + 1)
				: consumeCommandPrefix(words, index + 1);
		if (commandIndex === null) return "unclassified";
		index = commandIndex;
	}
	if (index >= words.length) return "unclassified";
	if (isShellWrapper(words[index] ?? "")) {
		const script = shellScriptArgument(words, index + 1);
		return script === null || script === undefined
			? "unclassified"
			: classifyEvidenceCommand(script);
	}
	if (words[index] === EVAL_WRAPPER) {
		const expression = words
			.slice(index + 1)
			.join(" ")
			.trim();
		return expression ? classifyEvidenceCommand(expression) : "unclassified";
	}
	const executable = commandBaseName(words[index] ?? "");
	const args = words.slice(index + 1);
	if (ENVIRONMENT_PRINT_COMMANDS.has(executable)) return "environment_probe";
	if (args.length === 1 && VERSION_PROBE_ARGUMENTS.has(args[0] ?? "")) {
		return "environment_probe";
	}
	if (
		executable === "test" &&
		args.length === 2 &&
		EXISTENCE_TEST_FLAGS.has(args[0] ?? "") &&
		(args[1] ?? "").length > 0
	) {
		return "existence_only";
	}
	if (
		executable === "[" &&
		args.length === 3 &&
		EXISTENCE_TEST_FLAGS.has(args[0] ?? "") &&
		(args[1] ?? "").length > 0 &&
		args[2] === "]"
	) {
		return "existence_only";
	}
	if (PRINT_COMMANDS.has(executable)) return "environment_probe";
	if (executable === "find") {
		// find with -exec or -delete can act on what it finds; plain find only lists.
		if (!args.includes("-exec") && !args.includes("-delete")) {
			return "existence_only";
		}
		return "unclassified";
	}
	if (
		(executable === "sha256sum" ||
			executable === "sha1sum" ||
			executable === "md5sum" ||
			executable === "cksum") &&
		(args.includes("-c") || args.includes("--check"))
	) {
		return "unclassified";
	}
	if (executable === "git") {
		const subcommand = args.find((arg) => !arg.startsWith("-"));
		if (subcommand && GIT_SHOW_ONLY_SUBCOMMANDS.has(subcommand)) {
			return "existence_only";
		}
		return "unclassified";
	}
	if (EXISTENCE_METADATA_COMMANDS.has(executable)) return "existence_only";
	return "unclassified";
}

function truncateUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	const ellipsis = "…";
	const contentBytes = maxBytes - Buffer.byteLength(ellipsis, "utf8");
	if (contentBytes <= 0) return "";
	let output = "";
	for (const character of value) {
		if (Buffer.byteLength(output + character, "utf8") > contentBytes) break;
		output += character;
	}
	return `${output}${ellipsis}`;
}

/** Format the advisory warning without changing authorization semantics. */
export function evidenceStrengthWarning(
	commands: readonly string[],
): string | null {
	const classification = classifyEvidenceStrength(commands);
	if (classification === "unclassified") return null;
	const prefix =
		classification === "environment_probe"
			? "verification evidence is environment-only: "
			: "verification evidence only checks existence: ";
	const suffix =
		classification === "environment_probe"
			? "; run a task-specific check."
			: "; run the real check through -x.";
	const commandLabel = commands.join(" ; ").replace(/\s+/g, " ").trim();
	const fixedBytes = Buffer.byteLength(`${prefix}""${suffix}`, "utf8");
	const truncated = truncateUtf8(commandLabel, 200 - fixedBytes);
	return `${prefix}"${truncated}"${suffix}`;
}

function isNoopExecutionSegment(command: string): boolean {
	const normalized = command.trim();
	if (normalized.length === 0) return true;
	if (/[()<>`$\n]/.test(normalized)) return false;
	const words = shellWords(normalized);
	if (!words) return true;
	let index = 0;
	while (ENV_WRAPPERS.has(words[index] ?? "")) {
		const commandIndex = consumeEnvPrefix(words, index + 1);
		if (commandIndex === null) return true;
		index = commandIndex;
	}
	while (
		COMMAND_WRAPPERS.has(words[index] ?? "") ||
		words[index] === EXEC_WRAPPER
	) {
		const commandIndex =
			words[index] === EXEC_WRAPPER
				? consumeExecPrefix(words, index + 1)
				: consumeCommandPrefix(words, index + 1);
		if (commandIndex === null) return true;
		index = commandIndex;
	}
	if (isShellWrapper(words[index] ?? "")) {
		const script = shellScriptArgument(words, index + 1);
		return script === null
			? true
			: script === undefined
				? false
				: isNoopExecutionCommand(script);
	}
	if (words[index] === EVAL_WRAPPER) {
		const expression = words
			.slice(index + 1)
			.join(" ")
			.trim();
		return expression.length === 0 || isNoopExecutionCommand(expression);
	}
	return NOOP_EXECUTION_COMMANDS.has(words[index] ?? "");
}

function isShellWrapper(command: string): boolean {
	if (SHELL_WRAPPERS.has(command)) return true;
	const match = command.match(/^\/(?:bin|usr\/bin)\/([^/]+)$/);
	return match !== null && SHELL_WRAPPERS.has(match[1] ?? "");
}

function splitSimpleControlChain(command: string): string[] | null {
	const segments: string[] = [];
	let segment = "";
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < command.length; index += 1) {
		const character = command[index] ?? "";
		if (quote) {
			if (quote === '"' && character === "\\") {
				if (index + 1 >= command.length) return null;
				segment += character + (command[index + 1] ?? "");
				index += 1;
			} else {
				if (character === quote) quote = null;
				segment += character;
			}
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			segment += character;
			continue;
		}
		if (character === "\\") {
			if (index + 1 >= command.length) return null;
			segment += character + (command[index + 1] ?? "");
			index += 1;
			continue;
		}
		if (";|&".includes(character)) {
			segments.push(segment);
			segment = "";
			if (
				(character === "|" || character === "&") &&
				command[index + 1] === character
			)
				index += 1;
			continue;
		}
		segment += character;
	}
	if (quote) return null;
	segments.push(segment);
	return segments;
}

function shellScriptArgument(
	words: string[],
	index: number,
): string | null | undefined {
	while (index < words.length) {
		const word = words[index] ?? "";
		if (word === "--") return undefined;
		if (word === SHELL_NOOP_EXEMPT) {
			const next = words[index + 1] ?? "";
			if (!next || next === "--" || next === "-" || next.startsWith("-")) {
				return null;
			}
			index += 1;
			continue;
		}
		if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word)) {
			return words[index + 1] ?? null;
		}
		if (word.startsWith("-")) return null;
		return undefined;
	}
	return undefined;
}

function consumeEnvPrefix(words: string[], index: number): number | null {
	while (index < words.length) {
		const word = words[index] ?? "";
		if (word === "--") return index + 1;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
			index += 1;
			continue;
		}
		if (ENV_FLAGS_WITHOUT_ARGUMENT.has(word)) {
			index += 1;
			continue;
		}
		if (ENV_FLAGS_WITH_ARGUMENT.has(word)) {
			if (index + 1 >= words.length) return null;
			index += 2;
			continue;
		}
		if (/^(?:-C|--chdir|-u|--unset)=/.test(word)) {
			index += 1;
			continue;
		}
		if (word.startsWith("-")) return null;
		return index;
	}
	return index;
}

function consumeCommandPrefix(words: string[], index: number): number | null {
	while (index < words.length) {
		const word = words[index] ?? "";
		if (word === "--") return index + 1;
		if (word === "-p") {
			index += 1;
			continue;
		}
		// Lookup-only forms do not execute their operands.
		if (word === "-v" || word === "-V") return null;
		if (word.startsWith("-")) return null;
		return index;
	}
	return index;
}

function consumeExecPrefix(words: string[], index: number): number | null {
	while (index < words.length) {
		const word = words[index] ?? "";
		if (word === "--") return index + 1;
		if (/^-[cl]+$/.test(word)) {
			index += 1;
			continue;
		}
		if (word === "-a") {
			if (index + 1 >= words.length) return null;
			index += 2;
			continue;
		}
		if (word.startsWith("-")) return null;
		return index;
	}
	return index;
}

function shellWords(command: string): string[] | null {
	const words: string[] = [];
	let word = "";
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < command.length; index += 1) {
		const character = command[index] ?? "";
		if (quote) {
			if (quote === '"' && character === "\\") {
				if (index + 1 >= command.length) return null;
				word += command[index + 1];
				index += 1;
			} else if (character === quote) quote = null;
			else word += character;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}
		if (character === "\\") {
			if (index + 1 >= command.length) return null;
			word += command[index + 1];
			index += 1;
			continue;
		}
		if (/\s/.test(character)) {
			if (word) words.push(word);
			word = "";
			continue;
		}
		word += character;
	}
	if (quote) return null;
	if (word) words.push(word);
	return words;
}

function stripShellComment(command: string): string {
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < command.length; index += 1) {
		const character = command[index];
		if (quote) {
			if (quote === '"' && character === "\\") index += 1;
			else if (character === quote) quote = null;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}
		if (
			character === "#" &&
			(index === 0 || /\s/.test(command[index - 1] ?? ""))
		)
			return command.slice(0, index);
	}
	return command;
}

export type EvidenceCompletionStatus = "missing" | "passed" | "failed";

export type EvidenceCompletionAuthorization = {
	status: EvidenceCompletionStatus;
	evidenceId?: string;
};

export function evidenceCompletionAuthorization(
	entries: EvidenceVerificationEntry[],
	policy: CompletionPolicy = "execution",
): EvidenceCompletionAuthorization {
	let authorization: EvidenceCompletionAuthorization = { status: "missing" };
	for (const entry of entries) {
		if (evidenceIsFailure(entry)) {
			authorization = { status: "failed" };
			continue;
		}
		if (
			(policy === "execution" && hasRunnableSuccessEvidence(entry)) ||
			typedNonExecutionSuccessEvidence(entry, policy)
		) {
			authorization = { status: "passed", evidenceId: entry.id as string };
		}
	}
	return authorization;
}

export function evidenceCompletionStatus(
	entries: EvidenceVerificationEntry[],
): EvidenceCompletionStatus {
	return evidenceCompletionAuthorization(entries).status;
}

export function assertArtifactCurrent(
	root: string,
	artifact: string,
	expectedHash: string,
): void {
	const resolved = resolveProjectPath(root, artifact);
	if (
		!resolved.ok ||
		!existsSync(resolved.value.path) ||
		!statSync(resolved.value.path).isFile()
	)
		throw new Error(`Authorizing artifact is missing: ${artifact}`);
	const currentHash = createHash("sha256")
		.update(readFileSync(resolved.value.path))
		.digest("hex");
	if (currentHash !== expectedHash)
		throw new Error(`Authorizing artifact changed after evidence: ${artifact}`);
}

function checkOpenArtifact(
	scope: string,
	content: string,
	taskFile: string,
	artifact: string,
	hash: unknown,
	projectRoot?: string,
) {
	// An explicitly configured workbench belongs to its caller even when it
	// lies inside another project. Discover a nested root only for other paths.
	const owned =
		projectRoot &&
		dirname(scope) === resolveProjectPaths(projectRoot).abs.wbDir;
	const project = owned ? undefined : loadProjectRoot(scope);
	const root = owned
		? projectRoot
		: project?.ok &&
				(!projectRoot ||
					resolveProjectPath(
						projectRoot,
						relative(projectRoot, project.value.root),
					).ok)
			? project.value.root
			: (projectRoot ?? resolve(scope, "../../.."));
	const copied = dirname(scope) !== resolveProjectPaths(root).abs.wbDir;
	const sessionId =
		copied && basename(taskFile).endsWith("_task_01.md")
			? basename(taskFile, "_task_01.md")
			: basename(scope);
	if (parseTaskLifecycleState(content, taskFile, sessionId).kind === "closed")
		return;
	if (
		(project && !project.ok && project.error.code !== 3) ||
		(!projectRoot && copied) ||
		typeof hash !== "string"
	)
		throw new Error("Invalid artifact context");
	assertArtifactCurrent(root, artifact, hash);
}

function doneTaskEvidenceIssue(
	task: VerifyTask,
	entries: EvidenceVerificationEntry[],
	evidenceScope: string,
	taskContent: string,
	projectRoot?: string,
): VerifyIssue | null {
	const attemptEntries = entries.filter(
		(entry) => (entry.attempt ?? 0) === task.attempt,
	);
	const authorization = evidenceCompletionAuthorization(
		attemptEntries,
		task.completionPolicy,
	);
	if (authorization.status === "failed") {
		return {
			type: "failed_evidence",
			taskId: task.id,
			file: task.file,
			line: task.line,
			message: `Task ${task.id} has blocking failed evidence`,
		};
	}
	if (authorization.status === "passed") {
		const authorizingEntry = attemptEntries.find(
			(entry) => entry.id === authorization.evidenceId,
		);
		if (
			task.completionPolicy === "artifact" &&
			typeof authorizingEntry?.artifact === "string"
		) {
			try {
				checkOpenArtifact(
					evidenceScope,
					taskContent,
					task.file,
					authorizingEntry.artifact,
					authorizingEntry.artifact_sha256,
					projectRoot,
				);
			} catch {
				return {
					type: "invalid_evidence",
					taskId: task.id,
					file: task.file,
					line: task.line,
					message: `Task ${task.id} authorizing artifact missing, changed or unverifiable`,
				};
			}
		}
		if (typeof authorizingEntry?.verification_run_id === "string") {
			try {
				const records = readVerificationRunLedgerAtSessionPath(evidenceScope);
				if (
					!verificationRunRecordsAuthorize(
						records,
						task.id,
						task.attempt,
						authorization.evidenceId ?? "",
						authorizingEntry.verification_run_id,
					)
				) {
					return {
						type: "invalid_evidence",
						taskId: task.id,
						file: task.file,
						line: task.line,
						message: `Task ${task.id} has run-tagged evidence without a complete matching verification run`,
					};
				}
			} catch (error) {
				return {
					type: "invalid_evidence",
					taskId: task.id,
					file: task.file,
					line: task.line,
					message: `Task ${task.id} has an invalid verification run ledger: ${(error as Error).message}`,
				};
			}
		}
		return null;
	}
	return {
		type: "missing_evidence",
		taskId: task.id,
		file: task.file,
		line: task.line,
		message: `Task ${task.id} marked done but lacks passed evidence`,
	};
}

function isCountedTaskState(state: string): state is CountedTaskState {
	return state in RESULT_COUNT_KEY_BY_STATE;
}

function invalidTaskStateIssue(task: VerifyTask): VerifyIssue {
	return {
		type: "invalid_task_state",
		taskId: task.id,
		file: task.file,
		line: task.line,
		message: `Task ${task.id} has invalid state: ${task.state}`,
	};
}

function incrementState(result: VerifyResult, task: VerifyTask): void {
	if (!isCountedTaskState(task.state)) {
		return;
	}
	const key = RESULT_COUNT_KEY_BY_STATE[task.state];
	result[key] += 1;
}

function recordTaskState(
	result: VerifyResult,
	task: VerifyTask,
	seenTaskIds: Map<string, VerifyTask>,
): void {
	const previous = seenTaskIds.get(task.id);
	if (previous) {
		result.issues.push({
			type: "duplicate_task_id",
			taskId: task.id,
			file: task.file,
			line: task.line,
			message: `Duplicate task id ${task.id}; first declared at ${previous.file}:${previous.line}`,
		});
	} else seenTaskIds.set(task.id, task);
	result.totalTasks += 1;
	if (!isCountedTaskState(task.state)) {
		result.issues.push(invalidTaskStateIssue(task));
	}
	incrementState(result, task);
	if (OPEN_STATES.has(task.state)) result.openTasks.push(task);
}

/** Verify one captured task document without touching the filesystem. */
export function verifyTaskText(content: string, file: string): VerifyResult {
	const result = emptyResult(dirname(file), false);
	result.taskFiles = [file];
	const tasks = parseTasks(content, file);
	if (tasks.length === 0) {
		result.issues.push({
			type: "missing_tasks",
			file,
			message: "No task rows found in canonical task file",
		});
		return result;
	}
	const seenTaskIds = new Map<string, VerifyTask>();
	for (const task of tasks) recordTaskState(result, task, seenTaskIds);
	result.allCompleted =
		result.openTasks.length === 0 && !result.issues.some(isBlockingVerifyIssue);
	return result;
}

export function verifyWorkbenchTasks(
	sessionPath: string,
	strict = false,
	projectRoot?: string,
): VerifyResult {
	const scanRoot = resolveVerifyScopeRoot(sessionPath);
	const result = emptyResult(scanRoot, strict);

	if (!existsSync(scanRoot)) {
		result.issues.push({
			type: "missing_session",
			message: `Session folder not found: ${scanRoot}`,
		});
		return result;
	}

	const taskFiles = findTaskFiles(scanRoot);
	result.taskFiles = taskFiles;
	if (taskFiles.length === 0) {
		result.allCompleted = !strict;
		result.issues.push({
			type: "missing_tasks",
			message: "No task files found in session",
		});
		return result;
	}

	const evidenceByScope = new Map<string, EvidenceLedger>();
	const seenTaskIdsByScope = new Map<string, Map<string, VerifyTask>>();

	for (const taskFile of taskFiles) {
		const content = readFileSync(taskFile, "utf8");
		const tasks = parseTasks(content, taskFile);
		if (strict) {
			result.issues.push(...findOpenChecklistItems(content, taskFile));
		}
		let scopedEvidence: EvidenceLedger | undefined;
		const evidenceScope = evidenceScopeFor(taskFile, scanRoot);
		if (strict) {
			scopedEvidence = evidenceByScope.get(evidenceScope);
			if (!scopedEvidence) {
				const ledger = loadEvidence(evidenceScope);
				evidenceByScope.set(evidenceScope, ledger);
				result.issues.push(...ledger.issues);
				scopedEvidence = ledger;
			}
		}

		for (const task of tasks) {
			let seenTaskIds = seenTaskIdsByScope.get(evidenceScope);
			if (!seenTaskIds) {
				seenTaskIds = new Map<string, VerifyTask>();
				seenTaskIdsByScope.set(evidenceScope, seenTaskIds);
			}
			recordTaskState(result, task, seenTaskIds);
			if (strict && task.state === "done") {
				const issue = doneTaskEvidenceIssue(
					task,
					scopedEvidence?.byTask.get(task.id) ?? [],
					evidenceScope,
					content,
					projectRoot,
				);
				if (issue) {
					result.issues.push(issue);
				}
			}
		}
	}

	result.allCompleted =
		result.openTasks.length === 0 && !result.issues.some(isBlockingVerifyIssue);
	return result;
}

export function formatVerifyReport(
	result: VerifyResult,
	verbose = false,
): string {
	const sessionLabel = relative(process.cwd(), result.sessionPath) || ".";
	const lines = [
		"Task Verification Report",
		`Session: ${sessionLabel}`,
		...(result.strict ? ["Mode: STRICT"] : []),
		"",
		"Summary:",
		`  Total tasks:     ${result.totalTasks}`,
		`  Completed:       ${result.completed}`,
	];

	if (result.moved > 0) {
		lines.push(`  Moved:           ${result.moved}`);
	}
	if (result.pending > 0) {
		lines.push(`  Pending:         ${result.pending}`);
	}
	if (result.inProgress > 0) {
		lines.push(`  In Progress:     ${result.inProgress}`);
	}
	if (result.implementedUntested > 0) {
		lines.push(`  Implemented:     ${result.implementedUntested}`);
	}
	if (result.testedNeedsSpecValidation > 0) {
		lines.push(`  Tested/Spec:     ${result.testedNeedsSpecValidation}`);
	}
	if (result.problem > 0) {
		lines.push(`  Problem:         ${result.problem}`);
	}

	if (result.openTasks.length > 0) {
		const visibleTasks = verbose
			? result.openTasks
			: result.openTasks.slice(0, VERIFY_REPORT_DETAIL_LIMIT);
		lines.push("", `Open Tasks: ${result.openTasks.length}`);
		for (const task of visibleTasks) {
			const file = relative(result.sessionPath, task.file);
			lines.push(
				`  ${task.id} | ${file}:${task.line} | ${task.state} | ${task.description}`,
			);
		}
		appendReportOmission(
			lines,
			result.openTasks.length - visibleTasks.length,
			"open task(s)",
			verbose,
		);
	}

	if (result.issues.length > 0) {
		const counts = new Map<VerifyIssue["type"], number>();
		for (const issue of result.issues) {
			counts.set(issue.type, (counts.get(issue.type) ?? 0) + 1);
		}
		lines.push("", `Issues: ${result.issues.length}`);
		for (const [type, count] of counts) {
			lines.push(`  ${type}: ${count}`);
		}
		const visibleIssues = verbose
			? result.issues
			: result.issues.slice(0, VERIFY_REPORT_DETAIL_LIMIT);
		lines.push("", verbose ? "Issue details:" : "Issue examples:");
		for (const issue of visibleIssues) {
			const location = issue.file
				? ` ${relative(result.sessionPath, issue.file)}:${issue.line}`
				: "";
			lines.push(`  ${issue.type}${location} - ${issue.message}`);
		}
		appendReportOmission(
			lines,
			result.issues.length - visibleIssues.length,
			"issue(s)",
			verbose,
		);
	}

	lines.push(
		"",
		result.allCompleted ? "All tasks completed." : "Verification failed.",
	);
	return `${lines.join("\n")}\n`;
}

const VERIFY_REPORT_DETAIL_LIMIT = 5;

function appendReportOmission(
	lines: string[],
	remaining: number,
	label: string,
	verbose: boolean,
): void {
	if (verbose || remaining <= 0) return;
	lines.push(
		`  ... ${remaining} more ${label} omitted; rerun with --verbose for full details.`,
	);
}

export function verifyAllSessions(
	root: string,
	strict = false,
	sessionFilter?: string[],
): VerifyResult[] {
	const wbRoot = resolveProjectPaths(root).abs.wbDir;
	const allSessionIds = sessionFilter ?? collectSessionIds(root);
	const results: VerifyResult[] = [];

	for (const sessionId of allSessionIds) {
		const sessionPath = resolve(wbRoot, sessionId);
		if (!existsSync(sessionPath)) {
			continue;
		}
		const result = verifyWorkbenchTasks(sessionPath, strict, root);
		result.sessionPath = sessionPath;
		results.push(result);
	}

	if (results.length === 0) {
		results.push(emptyResult(root, strict));
	}

	return results;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI colour codes requires the escape control character
const ANSI_ESCAPE = /\x1b\[[0-9;]*m/g;

// Every zero marker matches one whole summary line, anchored. A phrase in the
// middle of a line never counts.
const ZERO_TEST_MARKERS: readonly RegExp[] = [
	/^error: regex .+ matched 0 tests\..*$/m, // bun filter mismatch
	/^.*No test files found.*$/m, // vitest include/filter mismatch
	/^\s*No tests found,?\s*.*$/m, // jest filter mismatch
	/^testing: warning: no tests to run$/m, // go test -run mismatch
	/^\?\s+\S+\s+\[no test files\]\s*$/m, // go package without test files
	/^\s*ℹ tests 0\s*$/m, // node --test empty run
	/^\s*# tests 0\s*$/m, // node --test older TAP summary
	/^\s*0 passing \(\d+(?:\.\d+)?m?s\)\s*$/m, // mocha zero summary
	/^\s*0 pass\s*$/m, // bun all-skipped summary
	/^\s*Tests:\s+\d+ skipped, \d+ total\s*$/m, // jest all-skipped summary
	/^\s*Tests\s+\d+ skipped \(\d+\)\s*$/m, // vitest all-skipped summary
	/^=+\s*\d+ skipped in [\d.]+s\s*=+\s*$/m, // pytest all-skipped summary
];

const TESTS_RAN_MARKERS: readonly RegExp[] = [
	/^\s*[1-9]\d* pass/, // bun summary
	/\b[1-9]\d* passed/, // vitest/jest/pytest summary
	/\b[1-9]\d* passing/, // mocha summary
	/^\s*ℹ pass [1-9]/m, // node --test
	/^\s*# pass [1-9]/m, // node --test older TAP
	/^\s*--- PASS:/m, // go test
	/^ok\s+\S/m, // go test package line
	/Tests:\s+[1-9]\d* passed/, // jest summary
	/^\s*\(pass\)/m, // bun per-test line
];

/**
 * True only when the runner output explicitly says zero tests ran and nothing
 * in it says one or more ran. A missed warning is better than a false one.
 */
export function detectZeroTestRun(output: string): boolean {
	if (!output) return false;
	const plain = output.replace(ANSI_ESCAPE, "");
	if (!ZERO_TEST_MARKERS.some((marker) => marker.test(plain))) return false;
	return !TESTS_RAN_MARKERS.some((marker) => marker.test(plain));
}

/** Fixed-text warning; carries the class only, never child output. */
export function zeroTestWarning(command: string): string {
	const prefix = 'verification ran zero tests: "';
	const suffix = '"; check the filter or skipped tests.';
	const fixedBytes = Buffer.byteLength(prefix + suffix, "utf8");
	const truncated = truncateUtf8(
		command.replace(/\s+/g, " ").trim(),
		200 - fixedBytes,
	);
	return `${prefix}${truncated}${suffix}`;
}

/** The one command form both the declared-evidence warning and the done refusal name. */
export function declaredEvidenceCompletionCommand(
	session: string,
	taskId: string,
	command?: string,
): string {
	const trimmed = command?.trim();
	if (trimmed) {
		const escaped = trimmed.replace(/(["\\$`])/g, "\\$1");
		return `afol done -S ${session} -T ${taskId} -x "${escaped}"`;
	}
	return `afol done -S ${session} -T ${taskId} -x "<put your real verification command here>"`;
}

/**
 * One line telling the agent that declared evidence cannot complete the task.
 * Shared by the evidence-recording warning and the done refusal.
 */
export function declaredEvidenceCompletionNote(
	session: string,
	taskId: string,
	command?: string,
): string {
	return `evidence is declared, not observed: kept as a note, it does not complete ${taskId}; AFOL must run the check itself: ${declaredEvidenceCompletionCommand(session, taskId, command)}`;
}

const POSIX_BUILTINS_AND_KEYWORDS = new Set([
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"for",
	"while",
	"until",
	"do",
	"done",
	"case",
	"esac",
	"in",
	"function",
	"select",
	"time",
	"coproc",
	"cd",
	"echo",
	"exit",
	"export",
	"pwd",
	"readonly",
	"set",
	"shift",
	"test",
	"umask",
	"wait",
	"eval",
	"exec",
	"trap",
	"type",
	"hash",
	"command",
	"builtin",
	"local",
	"return",
	"break",
	"continue",
	"source",
	"declare",
	"typeset",
	"let",
	"mapfile",
	"read",
	"printf",
	"unset",
	"shopt",
	"pushd",
	"popd",
	"dirs",
	"jobs",
	"fg",
	"bg",
	"kill",
	"getopts",
	"true",
	"false",
	"alias",
	"unalias",
	"enable",
	"help",
	"logout",
	"suspend",
	"ulimit",
	"caller",
	"disown",
	"fc",
	"history",
	"compgen",
	"complete",
	"compopt",
	".",
	":",
	"[",
	"[[",
]);

// cmd.exe builtins — AFOL uses Node shell:true on win32, which is cmd.exe.
const CMD_BUILTINS = new Set([
	"assoc",
	"break",
	"call",
	"cd",
	"chdir",
	"cls",
	"color",
	"copy",
	"date",
	"del",
	"dir",
	"echo",
	"endlocal",
	"erase",
	"exit",
	"for",
	"ftype",
	"goto",
	"if",
	"md",
	"mkdir",
	"mklink",
	"move",
	"path",
	"pause",
	"popd",
	"prompt",
	"pushd",
	"rd",
	"rem",
	"ren",
	"rename",
	"rmdir",
	"set",
	"setlocal",
	"shift",
	"start",
	"time",
	"title",
	"type",
	"ver",
	"verify",
	"vol",
	"where",
]);

function statIsFile(candidate: string): boolean {
	try {
		return statSync(candidate).isFile();
	} catch {
		return false;
	}
}

function windowsPathLookup(
	word: string,
	env: NodeJS.ProcessEnv,
	pathext: readonly string[],
): boolean {
	const pathEnv = env.PATH ?? env.Path ?? env.path ?? "";
	const lower = word.toLowerCase();
	const hasExt = /\.[A-Za-z0-9]+$/.test(word);
	for (const dir of pathEnv.split(";")) {
		if (!dir) continue;
		if (hasExt) {
			if (statIsFile(`${dir}\\${word}`) || statIsFile(`${dir}/${word}`))
				return true;
			continue;
		}
		for (const ext of pathext) {
			const candidate = `${dir}\\${word}${ext}`;
			// case-insensitive: compare lowercase names when readdir succeeds
			if (statIsFile(candidate)) return true;
			if (statIsFile(candidate.toLowerCase())) return true;
		}
	}
	// case-insensitive fallback: scan dirs for a matching name
	for (const dir of pathEnv.split(";")) {
		if (!dir) continue;
		try {
			for (const entry of readdirSync(dir)) {
				const entryLower = entry.toLowerCase();
				if (hasExt && entryLower === lower) return true;
				if (
					!hasExt &&
					pathext.some((ext) => entryLower === `${lower}${ext.toLowerCase()}`)
				) {
					return true;
				}
			}
		} catch {
			// unreadable dir: keep looking; lookup failure means run, not refuse
		}
	}
	return false;
}

function posixPathLookup(word: string, env: NodeJS.ProcessEnv): boolean {
	const pathEnv = env.PATH ?? "";
	for (const dir of pathEnv.split(":")) {
		if (!dir) continue;
		try {
			if (statSync(`${dir}/${word}`).isFile()) return true;
		} catch {
			// keep looking
		}
	}
	return false;
}

/**
 * Decided pre-execution rule: the first word of a verification command must
 * be able to exist. Lines starting with an assignment, a parenthesis, a
 * brace, "!" or a quote skip the rule entirely and run as today. Unknown
 * platform/shell or a lookup failure means run, never refuse.
 * Returns the offending word when the command cannot exist, null otherwise.
 */
export function unresolvableCommandWord(
	command: string,
	root: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const trimmed = command.trimStart();
	if (trimmed.length === 0) return null;
	const first = trimmed[0] ?? "";
	if (
		first === "(" ||
		first === "{" ||
		first === "!" ||
		first === '"' ||
		first === "'"
	) {
		return null;
	}
	if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(trimmed)) return null;
	const word = (trimmed.split(/\s+/)[0] ?? "").trim();
	if (!word) return null;

	if (platform === "win32") {
		if (CMD_BUILTINS.has(word.toLowerCase())) return null;
		const hasSep = word.includes("/") || word.includes("\\");
		if (hasSep) {
			const normalized = word.replace(/\\/g, "/");
			const full =
				/^[A-Za-z]:[\\/]/.test(word) ||
				word.startsWith("\\") ||
				word.startsWith("/")
					? normalized
					: join(root, normalized);
			try {
				return existsSync(full) ? null : word;
			} catch {
				return null; // lookup failure: run, never refuse
			}
		}
		const pathext = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.PS1")
			.split(";")
			.filter((ext) => ext.length > 0);
		try {
			return windowsPathLookup(word, env, pathext) ? null : word;
		} catch {
			return null;
		}
	}

	if (platform !== "linux" && platform !== "darwin" && platform !== "freebsd") {
		return null; // unknown platform: run, never refuse
	}
	if (POSIX_BUILTINS_AND_KEYWORDS.has(word)) return null;
	if (word.includes("/")) {
		const full = word.startsWith("/") ? word : join(root, word);
		try {
			return existsSync(full) ? null : word;
		} catch {
			return null;
		}
	}
	try {
		return posixPathLookup(word, env) ? null : word;
	} catch {
		return null;
	}
}
