export type ExportRecord = {
	id: string;
	schemaVersion: number;
	region?: string;
	payloadBytes: number;
};

const REGIONS = new Set(["us", "eu", "br"]);

export function validateExport(record: ExportRecord): string[] {
	const errors: string[] = [];
	if (record.schemaVersion !== 2) errors.push("schema-version-must-be-2");
	if (!record.region || !REGIONS.has(record.region))
		errors.push("region-invalid");
	if (record.payloadBytes > 5 * 1024 * 1024) errors.push("payload-too-large");
	return errors.sort();
}
