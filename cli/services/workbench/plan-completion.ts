import { existsSync } from "node:fs";
import { readBoundedSourceFile } from "../io/safe-source";
import { planCriteriaForCompletion } from "./session-plan";

export function readPlanCompletionGate(
	planPath: string,
): (tasks: readonly string[]) => void {
	const clear = () => {};
	if (!existsSync(planPath)) return clear;
	const text = readBoundedSourceFile(planPath, "session plan", {
		maxBytes: 1_000_000,
		maxLines: 20_000,
		maxCandidates: 20_000,
	});
	if (
		!text ||
		!(
			text.includes("## Pending Criteria") ||
			text.includes("<!-- afol:session-plan-history:v1")
		)
	)
		return clear;
	const plan = planCriteriaForCompletion(text);
	if (plan.integrity !== "current")
		throw new Error(
			"Plan diverged; reconcile its history before completing work.",
		);
	return (tasks) => {
		const pending = plan.pending_criteria.find(
			(item) => tasks.includes(item.task_id) && item.status === "pending",
		);
		if (pending)
			throw new Error(
				`Task ${pending.task_id} has a pending criterion: ${pending.criterion}. Use afol session plan show before completion.`,
			);
	};
}

export function assertPlanCriteriaSatisfied(
	planPath: string,
	tasks: readonly string[],
) {
	readPlanCompletionGate(planPath)(tasks);
}
