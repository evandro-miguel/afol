import type { DurableJsonlIo } from "../services/events/ledger";
import { formatEventLedgerNearLimitWarning } from "../services/events/ledger-usage";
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
			if (warning && !warnings.includes(warning)) warnings.push(warning);
		},
	};
	return { ...runtime, eventLedgerIo: ledgerIo };
}
