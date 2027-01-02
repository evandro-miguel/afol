import { findUnquotedShellOperator } from "../../core/command-line";
import type { NewWorkstreamMetadata } from "../../services/workbench/lifecycle";
import { selectSingleOpenTask } from "../../services/workbench/lifecycle";
import {
	buildNextStepLines,
	closestFlag,
	listAllTaskRows,
	listLiveSessions,
	listStartedTasks,
} from "../../services/workbench/next-step";
import {
	defaultAllowGlobalFallback,
	resolveSession as resolveEffectiveSession,
} from "../../services/workbench/session-context";

type DetailedSessionResolution = {
	session: string;
	source: "explicit" | "env" | "context" | "global";
};

function resolveSessionDetailed(
	root: string,
	session: string,
	commandName: string,
): DetailedSessionResolution {
	const resolved = resolveEffectiveSession(root, {
		explicit: session,
		allowGlobalFallback: defaultAllowGlobalFallback(),
	});
	if (resolved) {
		return resolved;
	}
	// No session resolved: guide with the live sessions of this project.
	const live = listLiveSessions(root);
	if (live.length > 0) {
		const lines = buildNextStepLines(root, {
			command: commandName,
			session: live[0] as string,
		});
		throw new Error(
			`Missing --session for ${commandName}; set --session, AFOL_SESSION, or bind the current context with afol session bind.\n${lines.join("\n")}`,
		);
	}
	throw new Error(
		`Missing --session for ${commandName}; set --session, AFOL_SESSION, or bind the current context with afol session bind. No live session exists yet.\nnext: afol new "<theme>" -t "T-01 <task>" --no-spec-required --reason "<why>"`,
	);
}

/**
 * done/evidence may pick the task themselves only when exactly one task is
 * started in that session AND the session came from --session, AFOL_SESSION
 * or the branch/worktree binding — never from the shared global pointer.
 */
function resolveTaskWithGuidance(
	root: string,
	commandName: string,
	resolution: DetailedSessionResolution,
): string {
	const started = listStartedTasks(root, resolution.session);
	if (started.length === 1 && resolution.source !== "global") {
		const task = started[0];
		console.error(
			`using task ${task?.taskId}: the only started task in session ${resolution.session}`,
		);
		return task?.taskId ?? "";
	}
	const lines = buildNextStepLines(root, {
		command: commandName,
		session: resolution.session,
	});
	throw new Error(`Missing --task-id for ${commandName}.\n${lines.join("\n")}`);
}

import {
	isNoopExecutionCommand,
	unresolvableCommandWord,
} from "../../services/workbench/verify";
import { type FlagDef, parseFlagSpec } from "../flag-spec";
import type {
	CloseArgs,
	DoneArgs,
	EvidenceArgs,
	LogArgs,
	NewCommandArgs,
	SessionTaskJsonArgs,
	VerificationSpec,
	VerifyArgs,
} from "./types";
import {
	DEFAULT_VERIFICATION_TIMEOUT_MS,
	resolveSession,
	resolveVerificationTimeoutMs,
	resolveVerifySessionPath,
	resolveVerifyTargetPath,
	splitCommandLine,
} from "./verify";

const TASK_SELECTOR_ITEM_RE = /^T-(\d{2,3})(?:\.\.T-(\d{2,3}))?$/;
const TASK_SELECTOR_MAX_TASKS = 100;

export class DoneArgumentError extends Error {
	readonly code = "workbench.invalid_arguments";

	constructor(message: string) {
		super(message);
		this.name = "DoneArgumentError";
	}
}

function parseTaskSelector(selector: string): string[] {
	const taskIds: string[] = [];
	const seen = new Set<string>();
	for (const item of selector.split(",")) {
		const normalized = item.trim();
		const match = normalized.match(TASK_SELECTOR_ITEM_RE);
		if (!match) {
			throw new Error(`Invalid task selector: ${normalized || selector}.`);
		}
		const startText = match[1] ?? "";
		const endText = match[2];
		const start = Number.parseInt(startText, 10);
		const end = endText ? Number.parseInt(endText, 10) : start;
		if (end < start) {
			throw new Error(`Task range must be ascending: ${normalized}.`);
		}
		const fixedRangeWidth =
			endText && endText.length === startText.length
				? startText.length
				: undefined;
		for (let current = start; current <= end; current += 1) {
			const width =
				endText === undefined
					? startText.length
					: (fixedRangeWidth ?? Math.max(2, String(current).length));
			const taskId = `T-${String(current).padStart(width, "0")}`;
			if (!seen.has(taskId)) {
				seen.add(taskId);
				taskIds.push(taskId);
			}
			if (taskIds.length > TASK_SELECTOR_MAX_TASKS) {
				throw new Error(
					`Task selector supports at most ${TASK_SELECTOR_MAX_TASKS} tasks.`,
				);
			}
		}
	}
	return taskIds;
}

export function hasJsonFlag(args: readonly string[]): boolean {
	return args.includes("--json") || args.includes("-j");
}

export function parseNewArgs(args: string[]): NewCommandArgs {
	let theme = "";
	const rest: string[] = [];
	const metadata: NewWorkstreamMetadata = {};
	let json = false;
	let noSpecRequired = false;
	let force = false;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		const value = args[index + 1];
		if (!arg) {
			continue;
		}
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg === "--research" || arg === "--no-plan") {
			throw new Error(
				"`afol new` does not support research-only or no-plan sessions; use a normal workstream instead.",
			);
		}
		if (!theme && arg && !arg.startsWith("-")) {
			theme = arg;
			continue;
		}
		if (arg === "--intent") {
			if (!value) {
				throw new Error("Missing value for --intent in new.");
			}
			metadata.intent = value;
			index += 1;
			continue;
		}
		if (arg === "--feature-id") {
			if (!value) {
				throw new Error("Missing value for --feature-id in new.");
			}
			metadata.featureId = value;
			index += 1;
			continue;
		}
		if (arg === "--parent-spec") {
			if (!value) {
				throw new Error("Missing value for --parent-spec in new.");
			}
			metadata.parentSpec = value;
			index += 1;
			continue;
		}
		if (arg === "--no-spec-required") {
			noSpecRequired = true;
			continue;
		}
		if (arg === "--force") {
			force = true;
			continue;
		}
		if (arg === "--start") {
			metadata.startImmediately = true;
			continue;
		}
		if (arg === "--reason") {
			if (!value) {
				throw new Error(
					'Missing value for --reason in new.\nnext: afol new "<put your theme here>" -t "T-01 <put your task here>" --no-spec-required --reason "<put your reason here>"',
				);
			}
			metadata.noSpecRequiredReason = value;
			index += 1;
			continue;
		}
		if (arg === "--task") {
			if (!value) {
				throw new Error(
					'Missing value for --task in new.\nnext: afol new "<put your theme here>" -t "T-01 <put your task here>" --no-spec-required --reason "<put your reason here>"',
				);
			}
			metadata.task ??= value;
			metadata.tasks ??= [];
			metadata.tasks.push(value);
			index += 1;
			continue;
		}
		rest.push(arg);
	}
	if (!theme || theme === "--help" || theme === "-h") {
		throw new Error(
			'Missing theme for new workstream.\nnext: afol new "<put your theme here>" -t "T-01 <put your task here>" --no-spec-required --reason "<put your reason here>"',
		);
	}
	if (rest.length > 0) {
		const close = closestFlag(rest[0] ?? "", [
			"--json",
			"--research",
			"--no-plan",
			"--intent",
			"--feature-id",
			"--parent-spec",
			"--no-spec-required",
			"--reason",
			"--task",
			"--force",
			"--start",
		]);
		throw new Error(
			`Unknown new argument: ${rest[0]}` +
				(close ? `; did you mean ${close}?` : ""),
		);
	}
	if (force) {
		metadata.forceDuplicate = true;
	}
	if (metadata.noSpecRequiredReason && !noSpecRequired) {
		throw new Error("Missing --no-spec-required for new reason.");
	}
	if (noSpecRequired && !metadata.noSpecRequiredReason?.trim()) {
		throw new Error(
			"Missing --reason for --no-spec-required in new workstream.",
		);
	}
	if (
		noSpecRequired &&
		(metadata.featureId?.trim() || metadata.parentSpec?.trim())
	) {
		throw new Error(
			"new governance binding and waiver are mutually exclusive.",
		);
	}
	return { theme, metadata, json };
}

export function parseCloseArgs(args: string[], root: string): CloseArgs {
	let session = "";
	let json = false;
	let allowNoReport = false;
	let carryOpen = false;
	let discard = false;
	let reason = "";
	let summary = "";
	let admitLegacyBaseline = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg === "--session") {
			const value = args[i + 1];
			if (!value) {
				throw new Error("Missing value for --session in close.");
			}
			session = value;
			i += 1;
			continue;
		}
		if (arg === "--allow-no-report") {
			allowNoReport = true;
			continue;
		}
		if (arg === "--carry-open") {
			carryOpen = true;
			continue;
		}
		if (arg === "--discard") {
			discard = true;
			continue;
		}
		if (arg === "--admit-legacy-baseline") {
			admitLegacyBaseline = true;
			continue;
		}
		if (arg === "--summary" || arg === "-m") {
			const value = args[i + 1];
			if (!value) {
				throw new Error("Missing value for --summary in close.");
			}
			summary = value;
			i += 1;
			continue;
		}
		if (arg === "--reason") {
			const value = args[i + 1];
			if (!value) {
				throw new Error("Missing value for --reason in close.");
			}
			reason = value;
			i += 1;
			continue;
		}
		let closeHint = "";
		try {
			const resolved = resolveSessionDetailed(root, session, "close");
			closeHint = `\nnext: afol close --session ${resolved.session}`;
		} catch {
			closeHint = "";
		}
		throw new Error(`Unknown close argument: ${arg}${closeHint}`);
	}
	if (reason.trim() && !allowNoReport && !carryOpen && !discard) {
		throw new Error("Missing --allow-no-report for close reason.");
	}
	if (discard && !reason.trim()) {
		throw new Error("Missing --reason for close --discard.");
	}
	if (discard && (allowNoReport || carryOpen || summary.trim())) {
		throw new Error(
			"Cannot combine --discard with --allow-no-report, --carry-open, or --summary.",
		);
	}
	if (allowNoReport && !reason.trim()) {
		throw new Error("Missing --reason for close allow-no-report.");
	}
	if (allowNoReport && summary.trim()) {
		throw new Error("Cannot combine --summary with --allow-no-report.");
	}
	if (carryOpen && !reason.trim()) {
		throw new Error("Missing --reason for close carry-open.");
	}
	if (carryOpen && allowNoReport) {
		throw new Error("Cannot combine --carry-open with --allow-no-report.");
	}
	return {
		session: resolveSession(root, session, "close"),
		json,
		allowNoReport,
		carryOpen,
		discard,
		reason,
		summary,
		admitLegacyBaseline,
	};
}

export function parseSessionTaskArgs(
	args: string[],
	commandName: string,
	root: string,
	options: { allowAutoTask?: boolean } = {},
): SessionTaskJsonArgs {
	let session = "";
	let taskId = "";
	let json = false;
	let compact = false;
	let brief = false;
	let briefMode: "compact" | "full" | null = null;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg === "--compact") {
			compact = true;
			continue;
		}
		if (arg === "--brief") {
			const next = args[i + 1];
			if (next === "full") {
				briefMode = "full";
				i += 1;
			} else {
				briefMode = "compact";
			}
			brief = true;
			continue;
		}
		if (arg === "--session") {
			const value = args[i + 1];
			if (!value) {
				throw new Error(`Missing value for --session in ${commandName}.`);
			}
			session = value;
			i += 1;
			continue;
		}
		if (arg === "--task-id") {
			const value = args[i + 1];
			if (!value) {
				let hint = "";
				try {
					const resolved = resolveSessionDetailed(root, session, commandName);
					const lines = buildNextStepLines(root, {
						command: commandName,
						session: resolved.session,
					});
					hint = `\n${lines.join("\n")}`;
				} catch {
					hint = "";
				}
				throw new Error(
					`Missing value for --task-id in ${commandName}.${hint}`,
				);
			}
			taskId = value;
			i += 1;
			continue;
		}
		if (arg && !arg.startsWith("-") && !taskId) {
			taskId = arg;
			continue;
		}
		throw new Error(`Unknown ${commandName} argument: ${arg}`);
	}
	const detailed = resolveSessionDetailed(root, session, commandName);
	const resolvedSession = detailed.session;
	if (!taskId && options.allowAutoTask) {
		try {
			taskId = selectSingleOpenTask(root, resolvedSession);
		} catch (error) {
			const lines = buildNextStepLines(root, {
				command: commandName,
				session: resolvedSession,
			});
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`${message}\n${lines.join("\n")}`);
		}
	}
	if (!taskId) {
		const lines = buildNextStepLines(root, {
			command: commandName,
			session: resolvedSession,
		});
		throw new Error(
			`Missing --task-id for ${commandName}.\n${lines.join("\n")}`,
		);
	}
	const taskIds = parseTaskSelector(taskId);
	if (taskIds.length === 1) {
		const rows = listAllTaskRows(root, resolvedSession);
		if (rows.length > 0 && !rows.some((row) => row.taskId === taskIds[0])) {
			const lines = buildNextStepLines(root, {
				command: commandName,
				session: resolvedSession,
			});
			throw new Error(
				`Task ${taskIds[0]} not found in session ${resolvedSession}.\n${lines.join("\n")}`,
			);
		}
	}
	return {
		session: resolvedSession,
		taskId: taskIds[0] ?? taskId,
		taskIds,
		json,
		compact,
		brief,
		briefMode,
	};
}

export function parseEvidenceArgs(args: string[], root: string): EvidenceArgs {
	let session = "";
	let taskId = "";
	let positionalCommand = "";
	let positionalResult = "";
	let command = "";
	let result = "";
	let artifact = "";
	let note = "";
	let json = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		const value = args[i + 1];
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg === "--session") {
			if (!value) {
				throw new Error("Missing value for --session in evidence.");
			}
			session = value;
			i += 1;
			continue;
		}
		if (arg === "--task-id") {
			if (!value) {
				throw new Error(
					'Missing value for --task-id in evidence.\nnext: afol evidence --session <put your session here> --task-id T-01 --command "<put your command here>" --result pass',
				);
			}
			taskId = value;
			i += 1;
			continue;
		}
		if (arg === "--command") {
			if (!value) {
				throw new Error("Missing value for --command in evidence.");
			}
			command = value;
			i += 1;
			continue;
		}
		if (arg === "--result") {
			if (!value) {
				throw new Error("Missing value for --result in evidence.");
			}
			result = value;
			i += 1;
			continue;
		}
		if (arg === "--artifact") {
			if (!value) {
				throw new Error("Missing value for --artifact in evidence.");
			}
			artifact = value;
			i += 1;
			continue;
		}
		if (arg === "--note") {
			if (!value) {
				throw new Error("Missing value for --note in evidence.");
			}
			note = value;
			i += 1;
			continue;
		}
		if (arg && !arg.startsWith("-") && !taskId) {
			taskId = arg;
			continue;
		}
		if (arg && !arg.startsWith("-") && taskId && !positionalCommand) {
			positionalCommand = arg;
			continue;
		}
		if (
			arg &&
			!arg.startsWith("-") &&
			taskId &&
			positionalCommand &&
			!positionalResult
		) {
			positionalResult = arg;
			continue;
		}
		const close = closestFlag(arg ?? "", [
			"--json",
			"--session",
			"--task-id",
			"--command",
			"--result",
			"--artifact",
			"--note",
		]);
		throw new Error(
			`Unknown evidence argument: ${arg}` +
				(close ? `; did you mean ${close}?` : ""),
		);
	}

	const evidenceResolution = resolveSessionDetailed(root, session, "evidence");
	if (positionalCommand) {
		const esc = positionalCommand.replace(/(["\\$`])/g, "\\$1");
		throw new Error(
			`evidence does not take positional command text.\nnext: afol evidence --session ${evidenceResolution.session} --task-id ${taskId || "T-01"} --command "${esc}" --result "${positionalResult || "pass"}"`,
		);
	}
	if (!taskId) {
		taskId = resolveTaskWithGuidance(root, "evidence", evidenceResolution);
	}
	if (!command) {
		throw new Error("Missing --command for evidence.");
	}
	if (!result) {
		throw new Error("Missing --result for evidence.");
	}

	return {
		session: evidenceResolution.session,
		taskId,
		command,
		result,
		json,
		...(artifact ? { artifact } : {}),
		...(note ? { note } : {}),
	};
}

const DONE_MAX_VERIFICATION_STEPS = 8;
const DONE_MAX_ARGV_ENTRIES = 128;
const DONE_MAX_COMMAND_SIZE = 4_096;

function assertNonEmptyVerificationCommand(
	value: string,
	route: "--test" | "--test-shell" | "positional",
	argv?: readonly string[],
): void {
	if (!value.trim() || (argv && !(argv[0] ?? "").trim())) {
		throw new Error(`Empty ${route} command in done.`);
	}
}

function undoPasteSingleQuoting(quoted: string): string | null {
	if (!quoted.startsWith("'")) return null;
	let out = "";
	let index = 1;
	while (index < quoted.length) {
		const char = quoted[index] ?? "";
		if (char !== "'") {
			out += char;
			index += 1;
			continue;
		}
		if (quoted.slice(index, index + 4) === "'\\''") {
			out += "'";
			index += 4;
			continue;
		}
		if (index === quoted.length - 1) return out;
		return null;
	}
	return null;
}

/**
 * Encode raw so AFOL's own splitter reconstructs it byte for byte from inside
 * a double-quoted section. The splitter keeps backslashes inside quotes
 * literally except before a quote, where a run of k backslashes followed by a
 * quote decodes as floor(k/2) backslashes plus, for odd k, a literal quote.
 * Emitting 2k+1 backslashes before each quote therefore round-trips both the
 * backslash run and the quote. `$` and backticks stay unescaped on purpose:
 * bash -c must still run the original substitutions.
 */
function encodeForSplitterDoubleQuotes(raw: string): string {
	let out = "";
	let index = 0;
	while (index < raw.length) {
		const char = raw[index] ?? "";
		if (char === "\\") {
			let run = 0;
			while (raw[index + run] === "\\") run += 1;
			if (raw[index + run] === '"') {
				out += `${"\\".repeat(2 * run + 1)}"`;
				index += run + 1;
				continue;
			}
			out += "\\".repeat(run);
			index += run;
			continue;
		}
		if (char === '"') {
			out += '\\"';
			index += 1;
			continue;
		}
		out += char;
		index += 1;
	}
	return out;
}

/**
 * The original command re-quoted so it survives as one bash -c argument:
 * the suggested form can be pasted back into a POSIX shell as is.
 * Before printing, the form is undone through the same outer quoting and
 * AFOL's own splitter; only a byte-exact round-trip is printed. A missing
 * hint is better than a wrong one.
 */
export function bashShellWrappedForm(raw: string): string | null {
	if (raw.includes("\0")) return null;
	const payload = `bash -c "${encodeForSplitterDoubleQuotes(raw)}"`;
	const quoted = `'${payload.replace(/'/g, "'\\''")}'`;
	const undone = undoPasteSingleQuoting(quoted);
	if (undone === null) return null;
	let argv: string[] = [];
	try {
		argv = splitCommandLine(undone);
	} catch {
		return null;
	}
	if (
		argv.length !== 3 ||
		argv[0] !== "bash" ||
		argv[1] !== "-c" ||
		argv[2] !== raw
	) {
		return null;
	}
	return `-x ${quoted}`;
}

function argvShellRepairHint(raw: string): string {
	const wrapped = bashShellWrappedForm(raw);
	if (wrapped) return `Working form: ${wrapped}.`;
	return 'Fix: one -x per step, or local --test-shell "<cmd>".';
}

function assertArgvOnlyVerificationCommand(
	raw: string,
	argv: readonly string[],
): void {
	const shellOperator = findUnquotedShellOperator(raw);
	if (shellOperator) {
		throw new DoneArgumentError(
			`-x runs one program without a shell: found unquoted shell operator '${shellOperator.operator}'. ${argvShellRepairHint(raw)}`,
		);
	}
	const executable = argv[0] ?? "";
	if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(executable)) {
		throw new DoneArgumentError(
			`-x runs one program without a shell: '${executable}' looks like NAME=value; use 'env ${raw}' or the bash form. ${argvShellRepairHint(raw)}`,
		);
	}
	if (
		executable === "cd" ||
		executable === "export" ||
		executable === "source"
	) {
		throw new DoneArgumentError(
			`-x runs one program without a shell: starts with shell builtin '${executable}'. ${argvShellRepairHint(raw)}`,
		);
	}
}

function assertDoneVerificationLimits(
	verifications: readonly VerificationSpec[],
): void {
	if (verifications.length > DONE_MAX_VERIFICATION_STEPS) {
		throw new Error("done supports at most 8 --test verification steps.");
	}
	let aggregateUnicodeLength = 0;
	let aggregateByteLength = 0;
	for (const verification of verifications) {
		if (verification.mode !== "argv") continue;
		const argv = [verification.executable, ...verification.args];
		if (argv.length > DONE_MAX_ARGV_ENTRIES) {
			throw new Error("done supports at most 128 argv entries per step.");
		}
		aggregateUnicodeLength += argv.reduce(
			(total, token) => total + Array.from(token).length,
			0,
		);
		aggregateByteLength += argv.reduce(
			(total, token) => total + Buffer.byteLength(token, "utf8"),
			0,
		);
	}
	if (
		aggregateUnicodeLength > DONE_MAX_COMMAND_SIZE ||
		aggregateByteLength > DONE_MAX_COMMAND_SIZE
	) {
		throw new Error(
			"done verification commands have an aggregate limit of 4,096 Unicode characters and UTF-8 bytes.",
		);
	}
}

type DoneFlagState = {
	session: string;
	taskId: string;
	testCommands: string[];
	testShellCommand: string | null;
	verifications: VerificationSpec[];
	evidenceCommand: string | null;
	evidenceResult: string | null;
	requireSpecCheck: boolean;
	artifact: string;
	note: string;
	json: boolean;
	verificationTimeoutMs: number;
	noReuse: boolean;
	closeAfter: boolean;
};

const DONE_FLAG_SPECS: FlagDef<DoneFlagState>[] = [
	{
		names: ["--"],
		kind: "terminator",
		apply: (state, rest) => {
			if (state.testCommands.length > 0 || state.testShellCommand) {
				throw new Error(
					"Cannot combine positional verification with --test or --test-shell in done.",
				);
			}
			if (rest.length === 0) {
				throw new Error("Missing verification command after -- in done.");
			}
			assertNonEmptyVerificationCommand(rest[0] ?? "", "positional", rest);
			const verification: VerificationSpec = {
				mode: "argv",
				executable: rest[0] ?? "",
				args: rest.slice(1),
			};
			assertDoneVerificationLimits([verification]);
			state.verifications.push(verification);
		},
	},
	{ names: ["--json", "-j"], kind: "flag", key: "json" },
	{ names: ["--session"], kind: "value", key: "session" },
	{ names: ["--task-id"], kind: "value", key: "taskId" },
	{
		names: ["--test"],
		kind: "value",
		apply: (state, raw) => {
			if (state.testShellCommand) {
				throw new Error("Cannot use both --test and --test-shell in done.");
			}
			const argv = splitCommandLine(raw);
			assertNonEmptyVerificationCommand(raw, "--test", argv);
			assertArgvOnlyVerificationCommand(raw, argv);
			const verification: VerificationSpec = {
				mode: "argv",
				executable: argv[0] ?? "",
				args: argv.slice(1),
			};
			state.testCommands.push(raw);
			state.verifications.push(verification);
			assertDoneVerificationLimits(state.verifications);
		},
	},
	{
		names: ["--verification-timeout-ms"],
		kind: "value",
		validate: (_state, raw) => {
			if (!Number.isFinite(Number(raw))) {
				throw new Error(
					"Invalid --verification-timeout-ms in done: expected a finite integer.",
				);
			}
		},
		apply: (state, raw) => {
			state.verificationTimeoutMs = resolveVerificationTimeoutMs(Number(raw));
		},
	},
	{
		names: ["--test-shell"],
		kind: "value",
		apply: (state, raw) => {
			if (state.testCommands.length > 0) {
				throw new Error("Cannot use both --test and --test-shell in done.");
			}
			if (state.testShellCommand) {
				throw new Error("done supports only one --test-shell value.");
			}
			assertNonEmptyVerificationCommand(raw, "--test-shell");
			state.testShellCommand = raw;
		},
	},
	{ names: ["--command"], kind: "value", key: "evidenceCommand" },
	{ names: ["--result"], kind: "value", key: "evidenceResult" },
	{ names: ["--require-spec-check"], kind: "flag", key: "requireSpecCheck" },
	{ names: ["--no-reuse"], kind: "flag", key: "noReuse" },
	{ names: ["--close"], kind: "flag", key: "closeAfter" },
	{ names: ["--artifact"], kind: "value", key: "artifact" },
	{ names: ["--note"], kind: "value", key: "note" },
];

export function parseDoneArgs(args: string[], root: string): DoneArgs {
	const initialState: DoneFlagState = {
		session: "",
		taskId: "",
		testCommands: [],
		testShellCommand: null,
		verifications: [],
		evidenceCommand: null,
		evidenceResult: null,
		requireSpecCheck: false,
		noReuse: false,
		closeAfter: false,
		artifact: "",
		note: "",
		json: false,
		verificationTimeoutMs: DEFAULT_VERIFICATION_TIMEOUT_MS,
	};
	const parsed = parseFlagSpec(
		args,
		{
			flags: DONE_FLAG_SPECS,
			context: "done",
			positional: (state, arg) => {
				if (!arg || arg.startsWith("-") || state.taskId) return false;
				state.taskId = arg;
				return true;
			},
		},
		initialState,
	);
	const doneResolution = resolveSessionDetailed(root, parsed.session, "done");
	if (!parsed.taskId) {
		parsed.taskId = resolveTaskWithGuidance(root, "done", doneResolution);
	}
	let taskIds: string[];
	try {
		taskIds = parseTaskSelector(parsed.taskId);
	} catch {
		throw new DoneArgumentError("Invalid done task selector.");
	}
	if (
		(parsed.evidenceCommand && !parsed.evidenceResult) ||
		(!parsed.evidenceCommand && parsed.evidenceResult)
	) {
		throw new Error(
			"done requires both --command and --result when recording evidence.",
		);
	}
	const noop = [
		...parsed.testCommands,
		...parsed.verifications
			.filter((spec) => spec.mode === "argv")
			.map((spec) => [spec.executable, ...spec.args].join(" ").trim()),
		...(parsed.testShellCommand ? [parsed.testShellCommand] : []),
	].some(isNoopExecutionCommand);
	if (noop) {
		throw new DoneArgumentError(
			`Verification is a shell no-op and cannot authorize done.\nnext: afol done -S ${doneResolution.session} -T ${taskIds[0]} -x "<put your real verification command here>" --close`,
		);
	}
	const allCommands = [
		...parsed.testCommands,
		...(parsed.testShellCommand ? [parsed.testShellCommand] : []),
	];
	for (const command of allCommands) {
		const word = unresolvableCommandWord(command, root);
		if (word) {
			throw new DoneArgumentError(
				`not a command: ${word} — the first word of a verification must be a real command, a shell builtin, or an existing path.\nnext: afol done -S ${doneResolution.session} -T ${taskIds[0]} -x "<put your real verification command here>" --close`,
			);
		}
	}
	return {
		session: doneResolution.session,
		taskId: taskIds[0] ?? parsed.taskId,
		taskIds,
		testCommands: parsed.testCommands,
		testShellCommand: parsed.testShellCommand,
		verifications: parsed.verifications,
		verificationTimeoutMs: parsed.verificationTimeoutMs,
		noReuse: parsed.noReuse,
		closeAfter: parsed.closeAfter,
		evidenceCommand: parsed.evidenceCommand,
		evidenceResult: parsed.evidenceResult,
		...(parsed.artifact ? { artifact: parsed.artifact } : {}),
		...(parsed.note ? { note: parsed.note } : {}),
		requireSpecCheck: parsed.requireSpecCheck,
		json: parsed.json,
	};
}

const DONE_VALUE_FLAGS = new Set([
	"--session",
	"--task-id",
	"--test",
	"--test-shell",
	"--command",
	"--result",
	"--artifact",
	"--note",
	"--verification-timeout-ms",
]);

function tryDoneTaskSelector(value: string | undefined): string | null {
	if (!value) return null;
	try {
		parseTaskSelector(value);
		return value;
	} catch {
		return null;
	}
}

function peekDoneTaskSelectorFromArgv(args: readonly string[]): string | null {
	let positional: string | null = null;
	let flagged: string | null = null;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (!arg || arg === "--") break;
		if (arg === "--task-id") {
			flagged = tryDoneTaskSelector(args[index + 1]);
			index += 1;
			continue;
		}
		if (DONE_VALUE_FLAGS.has(arg)) {
			index += 1;
			continue;
		}
		if (arg.startsWith("-")) continue;
		positional ??= tryDoneTaskSelector(arg);
	}
	return flagged ?? positional;
}

/** Best-effort task ids from argv when parseDoneArgs throws before returning. */
export function peekDoneTaskIdsFromArgv(args: readonly string[]): string[] {
	const selector = peekDoneTaskSelectorFromArgv(args);
	return selector ? parseTaskSelector(selector) : [];
}

export function parseLogArgs(args: string[], root: string): LogArgs {
	let session = "";
	const messageParts: string[] = [];
	let json = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		const value = args[i + 1];
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg === "--session") {
			if (!value) {
				throw new Error("Missing value for --session in log.");
			}
			session = value;
			i += 1;
			continue;
		}
		if (arg === "--message" || arg === "-m") {
			if (!value) {
				throw new Error("Missing value for --message in log.");
			}
			messageParts.push(value);
			i += 1;
			continue;
		}
		if (arg?.startsWith("-")) {
			throw new Error(`Unknown log argument: ${arg}`);
		}
		if (arg) {
			messageParts.push(arg);
		}
	}
	const message = messageParts.join(" ").trim();
	if (!message) {
		throw new Error("Missing timeline message for log.");
	}
	return { session: resolveSession(root, session, "log"), message, json };
}

export function parseVerifyArgs(args: string[], root: string): VerifyArgs {
	let strict = false;
	let sessionPath = "";
	let json = false;
	let verbose = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--json" || arg === "-j") {
			json = true;
			continue;
		}
		if (arg === "--verbose" || arg === "-v") {
			verbose = true;
			continue;
		}
		if (arg === "--strict") {
			strict = true;
			continue;
		}
		if (arg === "--session") {
			const value = args[i + 1];
			if (!value) {
				throw new Error("Missing value for --session in verify.");
			}
			sessionPath = resolveVerifySessionPath(root, value);
			i += 1;
			continue;
		}
		if (arg === "-h" || arg === "--help") {
			throw new Error(
				"Usage: afol verify-tasks [session-path] [--strict] [--verbose]",
			);
		}
		if (arg?.startsWith("-")) {
			throw new Error(`Unknown verify argument: ${arg}`);
		}
		if (!sessionPath && arg) {
			sessionPath = resolveVerifyTargetPath(root, arg);
			continue;
		}
		throw new Error(`Unexpected verify argument: ${arg}`);
	}

	if (!sessionPath) {
		const bound = resolveEffectiveSession(root, {
			allowGlobalFallback: defaultAllowGlobalFallback(),
		});
		if (!bound)
			throw new Error(
				"Missing --session for verify; omit only when a session is active or bound. Example: afol vt -S <session-id> --strict",
			);
		sessionPath = resolveVerifySessionPath(root, bound.session);
	}

	return { sessionPath, strict, json, verbose };
}
