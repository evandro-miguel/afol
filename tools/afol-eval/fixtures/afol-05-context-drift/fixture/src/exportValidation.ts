export type ExportRecord = {
	id: string;
	schemaVersion: number;
	region?: string;
	payloadBytes: number;
};

export function validateExport(record: ExportRecord): string[] {
	const errors: string[] = [];
	if (record.schemaVersion < 1) errors.push("schema-version-required");
	if (record.payloadBytes > 10 * 1024 * 1024) errors.push("payload-too-large");
	return errors;
}
