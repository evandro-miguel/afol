export type WorkbenchHintContext = {
	session?: string;
	taskId?: string;
	command?: string;
	result?: string;
	theme?: string;
};

type LifecycleStep =
	| "new"
	| "start"
	| "evidence"
	| "done"
	| "close"
	| "log"
	| "quick-task"
	| "session-show";

function sessionId(ctx: WorkbenchHintContext): string {
	return ctx.session ?? "<session-id>";
}

function taskId(ctx: WorkbenchHintContext): string {
	return ctx.taskId ?? "T-01";
}

function escapeHint(value: string): string {
	return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function formatHintLine(hint: string): string {
	return `hint="${escapeHint(hint)}"`;
}

export function nextCommandHint(
	step: LifecycleStep,
	ctx: WorkbenchHintContext = {},
): string {
	const session = ctx.session ? ` -S ${ctx.session}` : "";
	switch (step) {
		case "new":
			return `afol st${session} ${taskId(ctx)}`;
		case "start":
			return `afol d${session} ${taskId(ctx)} -x "<put your real verification command here>" --close`;
		case "evidence": {
			const command = ctx.command?.trim();
			if (command) {
				const escaped = command.replace(/(["\\$`])/g, "\\$1");
				return `afol d ${taskId(ctx)} -x "${escaped}" --close`;
			}
			return `afol d ${taskId(ctx)} -x "<put your real verification command here>" --close`;
		}
		case "done":
			return `afol c${session}`;
		case "close":
		case "quick-task":
			return "afol s";
		case "log":
			return `afol d ${taskId(ctx)} -x "<put your real verification command here>" --close`;
		case "session-show":
			return `afol session show --session ${sessionId(ctx)}`;
	}
}

export function repairHintForStep(
	step: LifecycleStep,
	ctx: WorkbenchHintContext = {},
): string {
	const session = ctx.session ? ` -S ${ctx.session}` : "";
	switch (step) {
		case "new":
			return "afol n <theme> [-F <F-id>] [-P <spec-id>] [-t <summary>]";
		case "start":
			return `afol st${session} ${taskId(ctx)}`;
		case "evidence":
			return `afol e${session} ${taskId(ctx)} -c "<put your real verification command here>" -o passed`;
		case "done":
			return `afol d${session} ${taskId(ctx)} -x "<put your real verification command here>" --close`;
		case "close":
			return "afol c";
		case "log":
			return `afol l -m "<text>"`;
		case "quick-task":
			return `afol qt <theme> -c "<cmd>" [--no-spec-required --reason "<reason>"]`;
		case "session-show":
			return `afol session show --session ${sessionId(ctx)}`;
	}
}
