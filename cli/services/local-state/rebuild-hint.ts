export const LOCAL_STATE_REBUILD_COMMAND = "afol local-state rebuild";

export function withLocalStateRebuildHint(message: string): string {
	return `${message}; run ${LOCAL_STATE_REBUILD_COMMAND}`;
}
