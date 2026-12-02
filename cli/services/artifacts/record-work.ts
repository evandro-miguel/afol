import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import * as v from "valibot";
import { SourceIntegrityError } from "../io/safe-source";
import { withResourceLocks } from "../io/session-lock";
import { refreshRecordSearch } from "../state/record-search";
import { CaptureDirectory } from "./capture-directory";
import {
	digestBytes,
	OWNER_ID_RE,
	recordsDirectory,
	resolveRecordDirectory,
} from "./inventory";
import { resolveSessionOwner } from "./storage";

const id = v.pipe(v.string(), v.regex(OWNER_ID_RE));
const label = v.pipe(
	v.string(),
	v.trim(),
	v.minLength(1),
	v.maxLength(240),
	v.check((value) =>
		Array.from(value).every(
			(c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127,
		),
	),
);
const relation = v.picklist(["parent", "depends", "reference"]);
const change = v.variant("op", [
	v.object({
		op: v.literal("create"),
		kind: v.picklist(["task", "plan"]),
		title: label,
		steps: v.optional(v.pipe(v.array(label), v.maxLength(32))),
	}),
	v.object({ op: v.literal("rename"), title: label }),
	v.object({ op: v.literal("attach"), session: id }),
	v.object({ op: v.literal("detach"), session: id }),
	v.object({ op: v.literal("link"), relation, target: id }),
	v.object({ op: v.literal("unlink"), relation, target: id }),
	v.object({ op: v.literal("resolve"), reason: label }),
	v.object({ op: v.literal("reopen"), reason: label }),
]);
const ledger = v.object({
	version: v.literal(1),
	record: id,
	events: v.array(v.object({ previous: v.string(), at: v.string(), change })),
});
type Change = v.InferOutput<typeof change>;
type Ledger = v.InferOutput<typeof ledger>;
const fileName = "work-item.md";
const delimiter = "\n<!-- afol-record-history-v1 -->\n";
const maxBytes = 512 * 1024;

function project(data: Ledger) {
	const first = data.events[0]?.change;
	if (first?.op !== "create")
		throw new Error("Work history must begin with creation.");
	const links = {
		parent: new Set<string>(),
		depends: new Set<string>(),
		reference: new Set<string>(),
	};
	let title = first.title;
	const sessions = new Set<string>();
	let state: "open" | "resolved" = "open";
	for (const { change: event } of data.events) {
		if (event.op === "rename") title = event.title;
		if (event.op === "attach") sessions.add(event.session);
		if (event.op === "detach") sessions.delete(event.session);
		if (event.op === "link") links[event.relation].add(event.target);
		if (event.op === "unlink") links[event.relation].delete(event.target);
		if (event.op === "resolve") state = "resolved";
		if (event.op === "reopen") state = "open";
	}
	return {
		record: data.record,
		kind: first.kind,
		title,
		steps: first.steps ?? [],
		execution_sessions: [...sessions],
		state,
		parent: [...links.parent],
		depends: [...links.depends],
		reference: [...links.reference],
	};
}

function load(root: string, record: string) {
	const dir = resolveRecordDirectory(root, record);
	if (!dir.existed) return null;
	const handle = CaptureDirectory.open(
		root,
		relative(root, dir.recordDir),
		false,
	);
	try {
		// A crash between publish's link and temp cleanup leaves the complete
		// item paired with its own temp. Reads accept that exact pairing; the
		// next locked change settles it.
		const read = handle?.read(
			fileName,
			maxBytes,
			handle.pairedWithPublicationTemp(fileName) ? [2] : [1],
		);
		if (!read) return null;
		const raw = read.bytes.toString("utf8");
		const offset = raw.indexOf(delimiter);
		if (offset < 0)
			throw new SourceIntegrityError(
				"Record contains an unmanaged work-item.md; preserving it.",
			);
		let decoded: unknown;
		try {
			decoded = JSON.parse(raw.slice(offset + delimiter.length));
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			throw new SourceIntegrityError("Work record history is malformed.", {
				cause: error,
			});
		}
		const parsed = v.safeParse(ledger, decoded);
		if (!parsed.success)
			throw new SourceIntegrityError(
				"Work record history does not match its schema.",
			);
		const data = parsed.output;
		if (data.record !== record || format(data) !== raw)
			throw new SourceIntegrityError(
				"Work record identity or rendered state diverged.",
			);
		return {
			data,
			revision: digestBytes(read.bytes),
			item: project(data),
			bytes: read.bytes,
		};
	} finally {
		handle?.close();
	}
}

/** Read a validated snapshot of primary work history and its search metadata. */
export function readRecordWorkSnapshot(root: string, record: string) {
	const current = load(root, record);
	if (!current) return null;
	return {
		state: current.item.state,
		kind: current.item.kind,
		sessions: current.item.execution_sessions,
		revision: current.revision,
		bytes: current.bytes,
		updatedAt: current.data.events.at(-1)?.at ?? "",
	};
}

function format(data: Ledger): string {
	const item = project(data);
	return (
		`# ${item.title}\n\n${item.kind} ${item.record} is ${item.state}.\n` +
		item.steps.map((step, i) => `${i + 1}. ${step}\n`).join("") +
		item.execution_sessions
			.map((session) => `Execution session: ${session}\n`)
			.join("") +
		delimiter +
		JSON.stringify(data) +
		"\n"
	);
}

function required(root: string, record: string) {
	const current = load(root, record);
	if (!current) throw new Error(`Work item unavailable: ${record}`);
	return current;
}

function view(root: string, current: ReturnType<typeof required>) {
	const blocked_by = current.item.depends.filter(
		(other) => load(root, other)?.item.state !== "resolved",
	);
	return {
		...current.item,
		revision: current.revision,
		blocked_by,
		ready: current.item.state === "open" && blocked_by.length === 0,
		history_count: current.data.events.length,
		last_change: current.data.events.at(-1)?.change,
	};
}

export function showRecordWork(root: string, record: string) {
	return view(root, required(root, record));
}

function validateLink(
	root: string,
	owner: string,
	event: Extract<Change, { op: "link" }>,
) {
	const target = required(root, event.target);
	if (owner === event.target) throw new Error("Cannot link an item to itself.");
	if (event.relation === "reference") return;
	if (event.relation === "parent" && target.item.kind !== "plan")
		throw new Error("The parent must be a plan.");
	const stack = [event.target];
	const seen = new Set<string>();
	while (stack.length) {
		const next = stack.pop() as string;
		if (next === owner) throw new Error("This link would create a cycle.");
		if (seen.has(next)) continue;
		seen.add(next);
		if (seen.size > 256)
			throw new Error("Relationship traversal exceeds 256 items.");
		stack.push(...required(root, next).item[event.relation]);
	}
}

/** Under the records lock, finish or discard an interrupted work-item publish. */
function settleInterruptedPublication(root: string, record: string) {
	const dir = resolveRecordDirectory(root, record);
	if (!dir.existed) return;
	const handle = CaptureDirectory.open(
		root,
		relative(root, dir.recordDir),
		false,
	);
	if (!handle) return;
	try {
		if (!handle.settlePublicationTemp(fileName))
			throw new Error(
				"Record has an unattributed work-item publication temp; inspect it before retrying.",
			);
	} finally {
		handle.close();
	}
}

export function changeRecordWork(
	root: string,
	record: string | undefined,
	expected: string,
	operation: Change,
) {
	const event = v.parse(change, operation);
	const owner = record ?? `R-${randomUUID()}`;
	if (!OWNER_ID_RE.test(owner)) throw new Error("Invalid record ID");
	// Serialize relationship changes across records so inverse concurrent edges cannot both commit.
	return withResourceLocks(root, [recordsDirectory(root)], () => {
		settleInterruptedPublication(root, owner);
		const old = load(root, owner);
		if (
			old?.data.events.at(-1)?.previous === expected &&
			JSON.stringify(old.data.events.at(-1)?.change) === JSON.stringify(event)
		)
			return {
				...view(root, old),
				replayed: true,
				index: refreshRecordSearch(root, owner, fileName) ?? {
					status: "not_requested",
				},
			};
		if (expected !== (old?.revision ?? "new"))
			throw new Error(
				"Work revision conflict. Inspect the item before retrying.",
			);
		if ((old === null) !== (event.op === "create"))
			throw new Error("Create a new item or update an existing item.");
		if (
			(event.op === "link" || event.op === "unlink") &&
			event.relation === "depends" &&
			old?.item.state === "resolved"
		)
			throw new Error("Reopen the item before changing its dependencies.");
		if (event.op === "create" && event.kind !== "plan" && event.steps?.length)
			throw new Error("Only plans accept initial steps.");
		if (event.op === "attach") {
			resolveSessionOwner(root, event.session);
			if (old?.item.execution_sessions.includes(event.session))
				throw new Error("Execution session already attached.");
		}
		if (
			event.op === "detach" &&
			!old?.item.execution_sessions.includes(event.session)
		)
			throw new Error("Execution session is not attached.");
		if (event.op === "link") {
			validateLink(root, owner, event);
			if (old?.item[event.relation].includes(event.target))
				throw new Error("Link already exists.");
			if (event.relation === "parent" && old?.item.parent.length)
				throw new Error("Unlink the previous parent first.");
		}
		if (
			event.op === "unlink" &&
			!old?.item[event.relation].includes(event.target)
		)
			throw new Error("Link does not exist.");
		if (
			event.op === "resolve" &&
			old &&
			(old.item.state !== "open" || !view(root, old).ready)
		)
			throw new Error(
				"Only an open item with satisfied prerequisites can be resolved.",
			);
		if (event.op === "reopen" && old?.item.state !== "resolved")
			throw new Error("Only a resolved item can be reopened.");
		const data: Ledger = {
			version: 1,
			record: owner,
			events: [
				...(old?.data.events ?? []),
				{ previous: expected, at: new Date().toISOString(), change: event },
			],
		};
		const text = format(data);
		if (Buffer.byteLength(text) > maxBytes)
			throw new Error("Work history exceeds the bounded record size.");
		const { recordDir } = resolveRecordDirectory(root, owner);
		const handle = CaptureDirectory.open(root, relative(root, recordDir), true);
		if (!handle) throw new Error("Unable to publish work record.");
		try {
			if (!old) handle.publish(fileName, text);
			else {
				const live = handle.read(fileName, maxBytes);
				if (!live || digestBytes(live.bytes) !== expected)
					throw new Error("Work record changed during update.");
				handle.writeAtomic(fileName, text);
			}
		} finally {
			handle.close();
		}
		return {
			...view(root, required(root, owner)),
			replayed: false,
			index: refreshRecordSearch(root, owner, fileName) ?? {
				status: "not_requested",
			},
		};
	});
}
