import { envelopeErr, envelopeOk, stringifyEnvelope } from "../core/envelope";
import {
	type OperationContext,
	requiresApproval,
} from "../core/operation-context";
import { setTaskDependencies } from "../services/workbench/task-dependencies";
import { type FlagDef, parseFlagSpec } from "./flag-spec";
import type { CommandIo } from "./io";

type ParsedDependencyArgs = {
	json: boolean;
	session: string | null;
	taskId: string | null;
	dependsOn: string[];
	clear: boolean;
};

const TASK_ID_RE = /^T-\d{2,3}$/;

const FLAGS: readonly FlagDef<ParsedDependencyArgs>[] = [
	{ names: ["--json", "-j"], kind: "flag", key: "json" },
	{
		names: ["--session", "-S"],
		kind: "value",
		key: "session",
		rejectDashValue: true,
	},
	{
		names: ["--task-id", "-T"],
		kind: "value",
		key: "taskId",
		rejectDashValue: true,
	},
	{
		names: ["--depends-on"],
		kind: "multi",
		key: "dependsOn",
		rejectDashValue: true,
	},
	{ names: ["--clear-dependencies"], kind: "flag", key: "clear" },
];

function parseArgs(args: readonly string[]): ParsedDependencyArgs {
	return parseFlagSpec<ParsedDependencyArgs>(
		args,
		{ flags: FLAGS, context: "session depends" },
		{
			json: false,
			session: null,
			taskId: null,
			dependsOn: [],
			clear: false,
		},
	);
}

function errorCode(message: string): string {
	if (
		message.startsWith("Unknown session depends argument") ||
		message.startsWith("Missing value for") ||
		message.startsWith("Missing --") ||
		message.startsWith("Invalid task id")
	) {
		return "SESSION_PARSE_ERROR";
	}
	if (message.includes("session not found")) return "SESSION_NOT_FOUND";
	if (message.includes("requires local interactive approval")) {
		return "SESSION_APPROVAL_REQUIRED";
	}
	return "SESSION_DEPENDENCY_ERROR";
}

function emitError(message: string, json: boolean, io: CommandIo): number {
	if (json) {
		io.stdout(
			stringifyEnvelope(
				envelopeErr(errorCode(message), message, {
					action: "session.depends",
					exitCode: 2,
				}),
			),
		);
	} else {
		io.stderr(`for session command: ${message}`);
	}
	return 2;
}

export function runSessionDependenciesCommand(
	args: readonly string[],
	projectRoot: string,
	io: CommandIo,
	ctx: OperationContext,
): number {
	const json = args.includes("--json") || args.includes("-j");
	try {
		const parsed = parseArgs(args);
		if (!parsed.session) {
			throw new Error("Missing --session for session depends.");
		}
		if (!parsed.taskId) {
			throw new Error("Missing --task-id for session depends.");
		}
		if (!TASK_ID_RE.test(parsed.taskId)) {
			throw new Error(
				`Invalid task id ${JSON.stringify(parsed.taskId)}. List IDs with afol ss ready -S ${parsed.session}.`,
			);
		}
		if (parsed.clear && parsed.dependsOn.length > 0) {
			throw new Error("Use --clear-dependencies or --depends-on, not both.");
		}
		if (!parsed.clear && parsed.dependsOn.length === 0) {
			throw new Error(
				"session depends needs --depends-on <task-id,...> or --clear-dependencies.",
			);
		}
		const dependencies = parsed.clear
			? []
			: parsed.dependsOn.flatMap((value) => value.split(","));
		if (dependencies.some((id) => !TASK_ID_RE.test(id))) {
			throw new Error("Dependencies must be task ids such as T-02.");
		}
		if (requiresApproval(ctx)) {
			throw new Error("session depends requires local interactive approval");
		}
		const result = setTaskDependencies({
			root: projectRoot,
			session: parsed.session,
			taskId: parsed.taskId,
			dependencies,
		});
		const message =
			result.depends_on.length === 0
				? `session dependencies ${result.changed ? "cleared" : "unchanged"}: ${result.session} ${result.task_id}`
				: `session dependencies ${result.changed ? "updated" : "unchanged"}: ${result.session} ${result.task_id} blocked_by=${result.depends_on.join(",")}`;
		if (json) {
			io.stdout(
				stringifyEnvelope(
					envelopeOk(result, {
						action: "session.depends",
						exitCode: 0,
					}),
				),
			);
		} else {
			io.stdout(message);
		}
		return 0;
	} catch (error) {
		return emitError((error as Error).message ?? String(error), json, io);
	}
}
