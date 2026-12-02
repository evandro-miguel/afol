import {
	enumerateOwnerDirectory,
	enumerateRecordsPage,
	OWNER_ID_RE,
	resolveOwnerArtifactFile,
	resolveRecordDirectory,
} from "../artifacts/inventory";
import { readRecordWorkSnapshot } from "../artifacts/record-work";
import {
	indexedRecords,
	type RecordScope,
	readRecordText,
	recordReadLimit,
} from "../state/record-search";

type Match = {
	record: string;
	artifact: string;
	id: string;
	kind: string;
	state: string;
	sessions: string[];
	excerpt: string;
	digest: string;
	path: string;
	updated_at: string;
};
const rank = (state: string) =>
	state === "open" ? 0 : state === "context" ? 1 : 2;

function searchRecords(
	root: string,
	subject: string,
	indexed: boolean | "auto",
	scope: RecordScope,
	preview: boolean,
) {
	const query = subject.trim().toLowerCase();
	if ((!preview && !query) || query.length > 160)
		throw new Error("Use a subject of 1–160 characters.");
	if (scope.owner && !OWNER_ID_RE.test(scope.owner))
		throw new Error("Invalid standalone record scope.");
	const direct =
		(indexed !== true && scope.owner) ||
		(!scope.owner &&
		subject.startsWith("R-") &&
		OWNER_ID_RE.test(subject) &&
		resolveRecordDirectory(root, subject).existed
			? subject
			: undefined);
	let rows: ReturnType<typeof indexedRecords> = null;
	let indexFailed = false;
	if (!direct && indexed) {
		try {
			rows = indexedRecords(root, query, scope, preview);
		} catch (error) {
			if (indexed === true) throw error;
			indexFailed = true;
		}
	}
	if (!direct && indexed === true && !rows)
		throw new Error(
			"Record index unavailable. Run afol local-state rebuild --records or omit --indexed.",
		);
	const page =
		!rows && !direct ? enumerateRecordsPage({ root, limit: 100 }) : null;
	const owners = direct
		? [direct]
		: rows
			? [...new Set(rows.map((row) => row.owner))]
			: (page?.records ?? []);
	let partial = Boolean(
		rows ||
			indexFailed ||
			page?.coverage === "partial" ||
			page?.records_page.has_more,
	);
	let remaining = 1024 * 1024;
	const matches: Match[] = [];
	for (const record of owners) {
		try {
			const { recordDir, existed } = resolveRecordDirectory(root, record);
			if (!existed) {
				partial ||= Boolean(rows);
				continue;
			}
			const work = readRecordWorkSnapshot(root, record);
			if (scope.session && !work?.sessions.includes(scope.session)) continue;
			if (preview && work?.state === "resolved") continue;
			const indexedFiles = rows?.filter((row) => row.owner === record);
			const inventory = indexedFiles
				? null
				: enumerateOwnerDirectory({ dir: recordDir, maxEntries: 16 });
			partial ||= Boolean(
				inventory && (!inventory.complete || inventory.unsupportedCount > 0),
			);
			const files =
				inventory?.files ??
				indexedFiles?.map((row) =>
					row.file === "work-item.md" && work
						? { name: row.file, bytes: work.bytes.length }
						: resolveOwnerArtifactFile({
								dir: recordDir,
								relativePath: row.file,
							}),
				) ??
				[];
			for (const file of files) {
				if (
					!file ||
					file.bytes > remaining ||
					file.bytes > recordReadLimit(file.name)
				) {
					partial = true;
					continue;
				}
				remaining -= file.bytes;
				const text = readRecordText(
					root,
					recordDir,
					file.name,
					file.bytes,
					work,
				);
				const expected = indexedFiles?.find((row) => row.file === file.name);
				if (
					!text ||
					(file.name === "work-item.md" && work?.revision !== text.digest) ||
					(expected &&
						(expected.digest !== text.digest ||
							expected.work_revision !== (work?.revision ?? "")))
				) {
					partial = true;
					continue;
				}
				const kind =
					file.name === "work-item.md" ? (work?.kind ?? text.kind) : text.kind;
				if (preview && kind !== "handoff" && file.name !== "work-item.md")
					continue;
				const at = text.body.toLowerCase().indexOf(query);
				if (
					at < 0 &&
					![record, file.name, text.title, text.id].some((v) =>
						v.toLowerCase().includes(query),
					)
				)
					continue;
				const start = Math.max(0, at - 60);
				matches.push({
					record,
					artifact: file.name,
					id: text.id || record,
					kind,
					state: work?.state ?? "context",
					sessions: work?.sessions ?? [],
					excerpt: text.body.slice(start, start + 320),
					digest: text.digest,
					path: text.path,
					updated_at: work?.updatedAt || text.created,
				});
			}
		} catch {
			partial = true;
		}
	}
	matches.sort(
		(a, b) =>
			rank(a.state) - rank(b.state) ||
			b.updated_at.localeCompare(a.updated_at) ||
			a.record.localeCompare(b.record) ||
			Number(b.kind === "handoff") - Number(a.kind === "handoff") ||
			a.artifact.localeCompare(b.artifact),
	);
	const visible = preview
		? matches.filter(
				(m, i) => matches.findIndex((other) => other.record === m.record) === i,
			)
		: matches;
	partial ||= visible.length > 5;
	return {
		scope: "standalone_records",
		coverage: partial ? "partial" : "complete",
		outcome:
			visible.length > 1
				? "alternatives"
				: visible.length
					? "verified"
					: partial
						? "insufficient_coverage"
						: "no_candidate",
		matches: visible.slice(0, 5),
	};
}

export function findStandaloneRecords(
	root: string,
	subject: string,
	indexed = false,
	scope: RecordScope = {},
) {
	return searchRecords(root, subject, indexed, scope, false);
}
export function previewStandaloneRecords(
	root: string,
	scope: RecordScope = {},
) {
	return searchRecords(root, "", "auto", scope, true);
}
