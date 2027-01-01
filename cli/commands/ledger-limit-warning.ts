import type { DurableJsonlIo } from "../services/events/ledger";
import {
	EVENT_LEDGER_NEAR_LIMIT_CODE,
	formatEventLedgerNearLimitWarning,
} from "../services/events/ledger-usage";
import type { LifecycleAuxiliaryRuntime } from "../services/workbench/lifecycle";

export function observeLedgerNearLimitWarnings(
	root: string,
	runtime: LifecycleAuxiliaryRuntime,
	warnings: string[],
): LifecycleAuxiliaryRuntime {
	const ledgerIo: DurableJsonlIo = {
		...runtime.eventLedgerIo,
		afterAppendUsage: (usage) => {
			runtime.eventLedgerIo?.afterAppendUsage?.(usage);
			const warning = formatEventLedgerNearLimitWarning(root, usage);
			if (
				warning &&
				!warnings.some((existing) =>
					existing.startsWith(`${EVENT_LEDGER_NEAR_LIMIT_CODE}:`),
				)
			)
				warnings.push(warning);
		},
	};
	return { ...runtime, eventLedgerIo: ledgerIo };
}

export function eventLedgerNearLimitWarningCodes(
	warnings: readonly string[],
): string[] {
	return warnings.some((warning) =>
		warning.startsWith(`${EVENT_LEDGER_NEAR_LIMIT_CODE}:`),
	)
		? [EVENT_LEDGER_NEAR_LIMIT_CODE]
		: [];
}
