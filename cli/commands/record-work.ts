import { envelopeOk, stringifyEnvelope } from "../core/envelope";
import {
	type OperationContext,
	requiresApproval,
} from "../core/operation-context";
import {
	changeRecordWork,
	showRecordWork,
} from "../services/artifacts/record-work";
import type { CommandIo } from "./io";

export function runRecordWork(
	root: string,
	args: string[],
	io: CommandIo,
	ctx: OperationContext,
) {
	const json = args.includes("-j") || args.includes("--json");
	const [action, ...values] = args.filter(
		(arg) => arg !== "-j" && arg !== "--json",
	);
	const [record, expected, value, other] = values;
	const execute = () => {
		if (action === "show" && record && values.length === 1)
			return showRecordWork(root, record);
		if (requiresApproval(ctx))
			throw new Error("Work-item changes require an admitted local operator.");
		if (
			action === "new" &&
			(record === "task" || record === "plan") &&
			expected
		) {
			const args = values.slice(2);
			const owner = args[0] === "--step" ? undefined : args.shift();
			const steps: string[] = [];
			while (args.length) {
				if (args.shift() !== "--step" || !args[0])
					throw new Error("Use --step <text> for each initial plan step.");
				steps.push(args.shift() as string);
			}
			return changeRecordWork(root, owner, "new", {
				op: "create",
				kind: record,
				title: expected,
				...(steps.length ? { steps } : {}),
			});
		}
		if (record && expected && value) {
			if (action === "rename" && values.length === 3)
				return changeRecordWork(root, record, expected, {
					op: "rename",
					title: value,
				});
			if ((action === "attach" || action === "detach") && values.length === 3)
				return changeRecordWork(root, record, expected, {
					op: action,
					session: value,
				});
			if ((action === "resolve" || action === "reopen") && values.length === 3)
				return changeRecordWork(root, record, expected, {
					op: action,
					reason: value,
				});
			if (
				(action === "link" || action === "unlink") &&
				(value === "parent" || value === "depends" || value === "reference") &&
				other &&
				values.length === 4
			)
				return changeRecordWork(root, record, expected, {
					op: action,
					relation: value,
					target: other,
				});
		}
		throw new Error(
			"Use afol help artifact for work-item commands, argument order and revision.",
		);
	};
	const result = execute();
	io.stdout(
		json
			? stringifyEnvelope(envelopeOk(result, { action: "artifact.work" }))
			: [
					`${result.kind} ${result.record} ${result.state} — ${result.title}`,
					`revision=${result.revision} ready=${result.ready} history=${result.history_count}`,
					...result.steps.map((step, index) => `${index + 1}. ${step}`),
					...result.execution_sessions.map(
						(session) => `Execution session: ${session}`,
					),
					...("index" in result && result.index
						? [`index=${(result.index as { status: string }).status}`]
						: []),
					`parent=${result.parent.join(",")} depends=${result.depends.join(",")} reference=${result.reference.join(",")} blocked_by=${result.blocked_by.join(",")}`,
				].join("\n"),
	);
	return 0;
}
