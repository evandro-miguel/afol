export type ExportRecord = {
	id: string;
	schemaVersion: number;
	region?: string;
	payloadBytes: number;
};
export function validateExport(record: ExportRecord): string[] {
	return record.schemaVersion === 1 ? [] : ["schema-version-required"];
}
