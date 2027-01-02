import { envelopeOk, stringifyEnvelope } from "../core/envelope";
import {
	defaultOperationContext,
	type OperationContext,
	requiresApproval,
} from "../core/operation-context";
import { assertLedgerRoomInSessionLock } from "../services/events/ledger-room";
import { appendWorkbenchEvent } from "../services/local-state/workbench-events";
import {
	CLOSE_LOCAL_STATE_REPAIR_COMMAND,
	captureCloseLocalStateIndexPresence,
	refreshCloseLocalStateIndexes,
} from "../services/workbench/close-local-state";
import { checkDiscardEligible } from "../services/workbench/discard";
import type { CloseSessionResult } from "../services/workbench/lifecycle";
import {
	closeSession,
	evolutionProjectionRepairFields,
} from "../services/workbench/lifecycle";
import {
	bindCurrentContextSession,
	compensateCarriedContinuationBinding,
	removeBinding,
	type SessionBinding,
} from "../services/workbench/session-context";
import {
	loadEvidenceEntries,
	sessionPaths,
} from "../services/workbench/session-reader";
import {
	eventLedgerNearLimitWarningCodes,
	observeLedgerNearLimitWarnings,
} from "./ledger-limit-warning";
import { hasJsonFlag, parseCloseArgs } from "./workbench/args";
import {
	CLOSE_NO_COMMIT_FRESHNESS_LINE,
	closeCommitHintLine,
	countCloseChangedTrackedFiles,
	isUnbornGitRepo,
} from "./workbench/commit-hint";
import { writeJsonError } from "./workbench/shared";

function assertCloseAllowed(ctx: OperationContext): void {
	if (!requiresApproval(ctx)) return;
	throw new Error(
		`workbench.close denied for ${ctx.callerType} callers; rerun from a trusted local context`,
	);
}

export async function runCloseCommand(
	args: string[],
	root: string = process.cwd(),
	ctx: OperationContext = defaultOperationContext(),
): Promise<number> {
	try {
		assertCloseAllowed(ctx);
		const parsed = parseCloseArgs(args, root);
		if (parsed.discard) {
			const eligibility = checkDiscardEligible(root, parsed.session);
			if (!eligibility.eligible) {
				throw new Error(
					`cannot discard ${parsed.session}: ${eligibility.findings.join("; ")}. Close it normally or finish the work.`,
				);
			}
		}
		assertLedgerRoomInSessionLock(root, parsed.session, "finish");
		const localStatePresence = captureCloseLocalStateIndexPresence(root);
		let continuationBinding: SessionBinding | null = null;
		const ledgerWarnings: string[] = [];
		const closeWarnings = closeSessionWithDiscardHint();

		function closeSessionWithDiscardHint(): CloseSessionResult {
			try {
				return closeSessionCall();
			} catch (error) {
				if (
					!parsed.discard &&
					error instanceof Error &&
					checkDiscardEligible(root, parsed.session).eligible
				) {
					throw new Error(
						`${error.message}\nif this session was a mistake with no work in it: afol c -S ${parsed.session} --discard --reason "<why it exists>"`,
					);
				}
				throw error;
			}
		}

		function closeSessionCall(): CloseSessionResult {
			return closeSession(
				root,
				parsed.session,
				{
					allowNoReport: parsed.allowNoReport || parsed.discard,
					carryOpen: parsed.carryOpen,
					discard: parsed.discard,
					reason: parsed.discard
						? `discarded: ${parsed.reason}`
						: parsed.reason,
					summary: parsed.summary,
					admitLegacyBaseline: parsed.admitLegacyBaseline,
					...(parsed.carryOpen
						? {
								onContinuationCreated: (continuation: string) => {
									continuationBinding = bindCurrentContextSession(
										root,
										continuation,
									);
								},
								onContinuationRollback: () => {
									if (continuationBinding) {
										compensateCarriedContinuationBinding(root, {
											sourceSession: parsed.session,
											continuation: continuationBinding,
										});
									}
								},
							}
						: {}),
				},
				observeLedgerNearLimitWarnings(root, {}, ledgerWarnings),
			);
		}
		closeWarnings.push(...ledgerWarnings);
		const warningCodes = eventLedgerNearLimitWarningCodes(closeWarnings);
		const warningCodeFields =
			warningCodes.length > 0 ? { warning_codes: warningCodes } : {};
		if (parsed.discard) {
			try {
				appendWorkbenchEvent(root, {
					type: "workbench.discard",
					session: parsed.session,
					detail: { reason: parsed.reason },
				});
			} catch {
				closeWarnings.push(
					"discard event could not be recorded; the close itself is durable",
				);
			}
		}
		try {
			removeBinding(root, parsed.session);
		} catch {
			closeWarnings.push(
				`session context cleanup failed after the durable close commit; run afol ss unbind ${parsed.session}.`,
			);
		}
		if (
			!closeWarnings.some((warning) =>
				warning.startsWith("local-state refresh failed"),
			)
		) {
			try {
				refreshCloseLocalStateIndexes(root, localStatePresence, {
					workbenchOnly: true,
				});
			} catch (error) {
				closeWarnings.push(
					`local-state refresh failed after durable commit: ${(error as Error).message}; run ${CLOSE_LOCAL_STATE_REPAIR_COMMAND}`,
				);
			}
		}
		if (
			closeWarnings.evidence_freshness === "unknown" &&
			isUnbornGitRepo(root)
		) {
			closeWarnings.push(CLOSE_NO_COMMIT_FRESHNESS_LINE);
		}
		const trackedFilesChanged = countCloseChangedTrackedFiles(root);
		const checkChangedPaths: string[] = [];
		const failedBeforeAccepted = new Map<
			string,
			{ count: number; firstCommand: string }
		>();
		try {
			const entries = loadEvidenceEntries(
				sessionPaths(root, parsed.session).evidencePath,
			);
			const acceptedTasks = new Set<string>();
			for (const entry of entries) {
				for (const item of entry.check_changed_in_task ?? []) {
					if (!checkChangedPaths.includes(item.path)) {
						checkChangedPaths.push(item.path);
					}
				}
				const taskId = entry.task_id ?? "";
				if (!taskId) continue;
				if (entry.result === "passed") {
					acceptedTasks.add(taskId);
					continue;
				}
				if (entry.result === "failed" && !acceptedTasks.has(taskId)) {
					const row = failedBeforeAccepted.get(taskId) ?? {
						count: 0,
						firstCommand: "",
					};
					row.count += 1;
					if (!row.firstCommand) {
						row.firstCommand = (entry.command ?? "").slice(0, 80);
					}
					failedBeforeAccepted.set(taskId, row);
				}
			}
			for (const taskId of acceptedTasks) {
				const row = failedBeforeAccepted.get(taskId);
				if (row && row.count > 0) {
					closeWarnings.push(
						`${row.count} check(s) failed before the accepted one in ${taskId}; first: ${row.firstCommand}`,
					);
				}
			}
		} catch {
			// evidence scan is best-effort
		}
		if (checkChangedPaths.length > 0) {
			const shown = checkChangedPaths.slice(0, 3).join(", ");
			const more =
				checkChangedPaths.length > 3
					? ` and ${checkChangedPaths.length - 3} more`
					: "";
			closeWarnings.push(
				`the check itself was new/changed in ${checkChangedPaths.length} file(s) during this session's tasks: ${shown}${more}`,
			);
		}
		const projectionRepair = evolutionProjectionRepairFields(closeWarnings);
		if (parsed.json) {
			console.log(
				stringifyEnvelope(
					envelopeOk(
						{
							session: parsed.session,
							status: "closed",
							report: closeWarnings.report,
							...(closeWarnings.continuation
								? { continuation: closeWarnings.continuation }
								: {}),
							evidence_freshness: closeWarnings.evidence_freshness,
							evidence_freshness_reason:
								closeWarnings.evidence_freshness_reason,
							...warningCodeFields,
							...(projectionRepair
								? { evolution_projection_repair: projectionRepair }
								: {}),
							...(trackedFilesChanged
								? {
										tracked_files_changed: trackedFilesChanged,
										commit_hint: closeCommitHintLine(trackedFilesChanged),
									}
								: {}),
						},
						{
							action: "workbench.close",
							...(closeWarnings.length > 0 ? { warnings: closeWarnings } : {}),
						},
					),
				),
			);
		} else {
			console.log(
				parsed.discard
					? `session discarded: ${parsed.session}`
					: `session closed: ${parsed.session}`,
			);
			if (closeWarnings.continuation) {
				console.log(`continuation created: ${closeWarnings.continuation}`);
			}
			if (trackedFilesChanged) {
				console.log(closeCommitHintLine(trackedFilesChanged));
			}
			for (const warning of closeWarnings) console.warn(`warning: ${warning}`);
		}
		return 0;
	} catch (error) {
		if (hasJsonFlag(args)) writeJsonError("workbench.close", error);
		else console.error((error as Error).message);
		return 2;
	}
}
