import { envelopeErr, envelopeOk, stringifyEnvelope } from "../core/envelope";
import {
	isTrustedLocalInteractive,
	type OperationContext,
	requiresApproval,
} from "../core/operation-context";
import {
	acceptPendingPlanCriterion,
	addPendingPlanCriterion,
	readSessionPlan,
	SessionPlanError,
	type SessionPlanView,
	transferPendingPlanCriterion,
} from "../services/workbench/session-plan";
import { type FlagDef, parseFlagSpec } from "./flag-spec";
import type { CommandIo } from "./io";

type ParsedPlanArgs = {
	json: boolean;
	session: string | null;
	criterion: string | null;
	addCriterion: string | null;
	acceptCriterion: string | null;
	fromTask: string | null;
	toTask: string | null;
	evidence: string | null;
	expectedPreviousHash: string | null;
};

const FLAGS: readonly FlagDef<ParsedPlanArgs>[] = [
	{ names: ["--json", "-j"], kind: "flag", key: "json" },
	{
		names: ["--session", "-S"],
		kind: "value",
		key: "session",
		rejectDashValue: true,
	},
	{
		names: ["--criterion"],
		kind: "value",
		key: "criterion",
		rejectDashValue: true,
	},
	{
		names: ["--add-criterion"],
		kind: "value",
		key: "addCriterion",
		rejectDashValue: true,
	},
	{
		names: ["--accept-criterion"],
		kind: "value",
		key: "acceptCriterion",
		rejectDashValue: true,
	},
	{
		names: ["--from-task"],
		kind: "value",
		key: "fromTask",
		rejectDashValue: true,
	},
	{
		names: ["--to-task"],
		kind: "value",
		key: "toTask",
		rejectDashValue: true,
	},
	{
		names: ["--evidence"],
		kind: "value",
		key: "evidence",
		rejectDashValue: true,
	},
	{
		names: ["--expected-previous-hash"],
		kind: "value",
		key: "expectedPreviousHash",
		rejectDashValue: true,
	},
];

function parsePlanArgs(args: readonly string[]): ParsedPlanArgs {
	return parseFlagSpec<ParsedPlanArgs>(
		args,
		{
			flags: FLAGS,
			context: "session plan",
		},
		{
			json: false,
			session: null,
			criterion: null,
			addCriterion: null,
			acceptCriterion: null,
			fromTask: null,
			toTask: null,
			evidence: null,
			expectedPreviousHash: null,
		},
	);
}

function requireSession(parsed: ParsedPlanArgs): string {
	if (!parsed.session) {
		throw new Error(
			"Missing --session for session plan; implicit sessions are not used.",
		);
	}
	return parsed.session;
}

function requireAmendFields(parsed: ParsedPlanArgs):
	| {
			operation: "add";
			criterion: string;
			toTask: string;
			expectedPreviousHash: string;
	  }
	| {
			operation: "transfer";
			criterion: string;
			fromTask: string;
			toTask: string;
			expectedPreviousHash: string;
	  }
	| {
			operation: "accept";
			criterion: string;
			toTask: string;
			evidence: string;
			expectedPreviousHash: string;
	  } {
	const criteria = [
		parsed.criterion,
		parsed.addCriterion,
		parsed.acceptCriterion,
	].filter((value) => value !== null);
	if (criteria.length > 1) {
		throw new Error(
			"Choose only one of --criterion, --add-criterion, or --accept-criterion.",
		);
	}
	const criterion =
		parsed.acceptCriterion ?? parsed.addCriterion ?? parsed.criterion;
	if (criterion === null) {
		throw new Error(
			"Missing --criterion, --add-criterion, or --accept-criterion for session plan amend.",
		);
	}
	if (parsed.toTask === null) {
		throw new Error("Missing --to-task for session plan amend.");
	}
	if (parsed.expectedPreviousHash === null) {
		throw new Error("Missing --expected-previous-hash for session plan amend.");
	}
	if (
		(parsed.addCriterion !== null || parsed.acceptCriterion !== null) &&
		parsed.fromTask !== null
	) {
		throw new Error(
			"--from-task is supported only when transferring a criterion.",
		);
	}
	if (parsed.acceptCriterion !== null) {
		if (parsed.evidence === null) {
			throw new Error("Missing --evidence for session plan amend acceptance.");
		}
		return {
			operation: "accept",
			criterion,
			toTask: parsed.toTask,
			evidence: parsed.evidence,
			expectedPreviousHash: parsed.expectedPreviousHash,
		};
	}
	if (parsed.evidence !== null) {
		throw new Error("--evidence is supported only with --accept-criterion.");
	}
	if (parsed.fromTask === null) {
		return {
			operation: "add",
			criterion,
			toTask: parsed.toTask,
			expectedPreviousHash: parsed.expectedPreviousHash,
		};
	}
	return {
		operation: "transfer",
		criterion,
		fromTask: parsed.fromTask,
		toTask: parsed.toTask,
		expectedPreviousHash: parsed.expectedPreviousHash,
	};
}

function actionFor(subcommand: string): string {
	return `session.plan.${subcommand || "help"}`;
}

function formatView(view: SessionPlanView): string[] {
	const lines = [
		`session plan: ${view.session} revision=${view.revision} integrity=${view.integrity}`,
		`  status: ${view.session_status}`,
		`  plan_hash: ${view.plan_hash}`,
		"  pending criteria:",
	];
	if (view.pending_criteria.length === 0) lines.push("    (none)");
	for (const entry of view.pending_criteria) {
		lines.push(`    ${entry.task_id}: ${entry.criterion} [${entry.status}]`);
	}
	lines.push("  amendments:");
	if (view.amendments.length === 0) lines.push("    (none)");
	for (const entry of view.amendments) {
		const change =
			entry.action === "add_pending_criterion"
				? `added ${JSON.stringify(entry.criterion)} to ${entry.to_task}`
				: entry.action === "transfer_pending_criterion"
					? `transferred ${JSON.stringify(entry.criterion)} ${entry.from_task} -> ${entry.to_task}`
					: entry.action === "drop_pending_criterion"
						? `dropped ${JSON.stringify(entry.criterion)} from ${entry.to_task} (${entry.reason ?? "no reason"})`
						: `accepted ${JSON.stringify(entry.criterion)} for ${entry.to_task} using ${entry.evidence_id}`;
		lines.push(
			`    r${entry.revision}: ${change} (previous=${entry.previous_hash})`,
		);
	}
	return lines;
}

function errorCode(error: unknown): string {
	if (error instanceof SessionPlanError) {
		return `SESSION_PLAN_${error.code.toUpperCase()}`;
	}
	const message = (error as Error).message ?? "";
	if (
		message.startsWith("Unknown session plan argument") ||
		message.startsWith("Missing value for") ||
		message.startsWith("Missing --") ||
		message.startsWith("Missing --criterion") ||
		message.startsWith("Missing --from-task") ||
		message.startsWith("Missing --to-task") ||
		message.startsWith("Missing --expected-previous-hash")
	) {
		return "SESSION_PARSE_ERROR";
	}
	if (message.includes("requires local interactive approval")) {
		return "SESSION_APPROVAL_REQUIRED";
	}
	return "SESSION_PLAN_ERROR";
}

/** Read or amend a session's canonical plan using an explicit session id. */
export function runSessionPlanCommand(
	args: readonly string[],
	projectRoot: string,
	io: CommandIo,
	ctx: OperationContext,
): number {
	const subcommand = args[0] ?? "";
	const json = args.includes("--json") || args.includes("-j");
	try {
		if (subcommand !== "show" && subcommand !== "amend") {
			throw new Error(
				`Unknown session plan action '${subcommand || "(missing)"}'; use show or amend.`,
			);
		}
		const parsed = parsePlanArgs(args.slice(1));
		const session = requireSession(parsed);
		if (subcommand === "show") {
			if (
				parsed.criterion !== null ||
				parsed.addCriterion !== null ||
				parsed.acceptCriterion !== null ||
				parsed.fromTask !== null ||
				parsed.toTask !== null ||
				parsed.evidence !== null ||
				parsed.expectedPreviousHash !== null
			) {
				throw new Error(
					"Amendment flags are supported only by session plan amend.",
				);
			}
			const view = readSessionPlan(projectRoot, session);
			if (parsed.json) {
				io.stdout(
					stringifyEnvelope(
						envelopeOk(view, {
							action: actionFor(subcommand),
							exitCode: 0,
						}),
					),
				);
			} else {
				for (const line of formatView(view)) io.stdout(line);
			}
			return 0;
		}

		const fields = requireAmendFields(parsed);
		if (
			(fields.operation === "accept" && !isTrustedLocalInteractive(ctx)) ||
			(fields.operation !== "accept" && requiresApproval(ctx))
		) {
			throw new Error("session plan amend requires local interactive approval");
		}
		const result =
			fields.operation === "add"
				? addPendingPlanCriterion(projectRoot, {
						session,
						criterion: fields.criterion,
						toTask: fields.toTask,
						expectedPreviousHash: fields.expectedPreviousHash,
					})
				: fields.operation === "transfer"
					? transferPendingPlanCriterion(projectRoot, {
							session,
							criterion: fields.criterion,
							fromTask: fields.fromTask,
							toTask: fields.toTask,
							expectedPreviousHash: fields.expectedPreviousHash,
						})
					: acceptPendingPlanCriterion(projectRoot, {
							session,
							criterion: fields.criterion,
							toTask: fields.toTask,
							evidenceId: fields.evidence,
							expectedPreviousHash: fields.expectedPreviousHash,
						});
		const nextCommand =
			fields.operation === "transfer"
				? `afol s -S ${session.trim()} -T ${fields.fromTask} -j`
				: undefined;
		if (parsed.json) {
			io.stdout(
				stringifyEnvelope(
					envelopeOk(
						nextCommand ? { ...result, next_command: nextCommand } : result,
						{ action: actionFor(subcommand), exitCode: 0 },
					),
				),
			);
		} else {
			io.stdout(
				`session plan ${result.status}: ${session} revision=${result.revision} hash=${result.plan_hash}`,
			);
			io.stdout(
				fields.operation === "add"
					? `  pending criterion ${JSON.stringify(fields.criterion)} added to ${fields.toTask}; evidence written=no`
					: fields.operation === "transfer"
						? `  pending criterion ${JSON.stringify(fields.criterion)} moved ${fields.fromTask} -> ${fields.toTask}; evidence written=no`
						: `  criterion ${JSON.stringify(fields.criterion)} accepted for ${fields.toTask} using existing evidence ${fields.evidence}; evidence written=no`,
			);
			if (nextCommand) io.stdout(`  inspect original task: ${nextCommand}`);
		}
		return 0;
	} catch (error) {
		const message = (error as Error).message ?? String(error);
		if (json) {
			io.stdout(
				stringifyEnvelope(
					envelopeErr(errorCode(error), message, {
						action: actionFor(subcommand),
						exitCode: 2,
					}),
				),
			);
		} else {
			io.stderr(`for session plan: ${message}`);
		}
		return 2;
	}
}
