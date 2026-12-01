import {
	enumerateOwnerDirectory,
	enumerateRecordsPage,
	OWNER_ID_RE,
	resolveRecordDirectory,
} from "../artifacts/inventory";
import {
	indexedRecordOwners,
	readRecordText,
	recordReadLimit,
} from "../state/record-search";

function selectOwners(root: string, subject: string, indexed: boolean) {
	if (
		subject.startsWith("R-") &&
		OWNER_ID_RE.test(subject) &&
		resolveRecordDirectory(root, subject).existed
	) {
		return { records: [subject], partial: false };
	}
	if (indexed) {
		const records = indexedRecordOwners(root, subject.toLowerCase());
		if (records === null)
			throw new Error(
				"Record index unavailable. Run afol local-state rebuild --records or omit --indexed.",
			);
		return { records, partial: true };
	}
	const page = enumerateRecordsPage({ root, limit: 32 });
	return {
		records: page.records,
		partial:
			page.coverage === "partial" ||
			page.records_page.has_more ||
			page.unsupported_count > 0,
	};
}

/** Search the redacted text of standalone records without changing session binding. */
export function findStandaloneRecords(
	root: string,
	subject: string,
	indexed = false,
) {
	const query = subject.trim().toLowerCase();
	if (!query || query.length > 160)
		throw new Error("Use a subject of 1–160 characters.");
	const catalog = selectOwners(root, subject.trim(), indexed);
	let partial = catalog.partial;
	let remaining = 1024 * 1024;
	const matches: { record: string; artifact: string; excerpt: string }[] = [];
	outer: for (const record of catalog.records) {
		const { recordDir, existed } = resolveRecordDirectory(root, record);
		if (!existed) {
			partial = true;
			continue;
		}
		const inventory = enumerateOwnerDirectory({
			dir: recordDir,
			maxEntries: 16,
		});
		partial ||= !inventory.complete || inventory.unsupportedCount > 0;
		for (const file of inventory.files) {
			if (file.bytes > remaining || file.bytes > recordReadLimit(file.name)) {
				partial = true;
				continue;
			}
			remaining -= file.bytes;
			const text = readRecordText(root, recordDir, file.name);
			if (!text) {
				partial = true;
				continue;
			}
			const { body, title } = text;
			const at = body.toLowerCase().indexOf(query);
			if (
				at < 0 &&
				![record, file.name, title].some((value) =>
					value.toLowerCase().includes(query),
				)
			)
				continue;
			const start = Math.max(0, at - 60);
			if (matches.length === 5) {
				partial = true;
				break outer;
			}
			matches.push({
				record,
				artifact: file.name,
				excerpt: body.slice(start, start + 320),
			});
		}
	}
	return {
		scope: "standalone_records",
		coverage: partial ? "partial" : "complete",
		matches,
	};
}
