import { envelopeErr, envelopeOk, stringifyEnvelope } from "../core/envelope";
import {
	assertAdmittedOperationContext,
	defaultOperationContext,
	isActionAllowed,
	type OperationContext,
} from "../core/operation-context";
import {
	ArtifactSaveError,
	pendingArtifacts,
	recoverArtifact,
	saveArtifact,
} from "../services/artifacts/storage";
import type { ArtifactSaveReceipt } from "../services/artifacts/types";
import { type CommandIo, DEFAULT_IO } from "./io";

import { runRecordWork } from "./record-work";

const POLICY = { action: "artifact.save", sideEffect: "write" as const };

type ParsedSaveArgs = {
	kind?: string;
	text?: string;
	file?: string;
	sourceDigest?: string;
	title?: string;
	sessions: string[];
	records: string[];
	standalone: boolean;
	requestId?: string;
	json: boolean;
};

function parseSaveArgs(args: readonly string[]): ParsedSaveArgs {
	const parsed: ParsedSaveArgs = {
		sessions: [],
		records: [],
		standalone: false,
		json: false,
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		const next = (literal = false): string => {
			const value = args[index + 1];
			if (value === undefined || (!literal && value.startsWith("-")))
				throw new Error(`artifact save ${arg} requires a value`);
			index += 1;
			return value;
		};
		if (arg === "--json" || arg === "-j") parsed.json = true;
		else if (arg === "--standalone") parsed.standalone = true;
		else if (arg === "--kind") parsed.kind = next();
		else if (arg === "--text") parsed.text = next(true);
		else if (arg === "--file") parsed.file = next();
		else if (arg === "--title") parsed.title = next();
		else if (arg === "--session") parsed.sessions.push(next());
		else if (arg === "--record") parsed.records.push(next());
		else if (arg === "--request-id") parsed.requestId = next();
		else if (arg === "--source-digest") parsed.sourceDigest = next();
		else throw new Error(`Unknown artifact save argument: ${arg}`);
	}
	return parsed;
}

function formatReceipt(receipt: ArtifactSaveReceipt): string {
	return [
		`saved ${receipt.path}`,
		`owner=${receipt.owner.kind}:${receipt.owner.id}`,
		`digest=${receipt.content_digest}`,
		`bytes=${receipt.bytes}`,
		`persisted=${receipt.persisted} duplicate=${receipt.duplicate}`,
		`index=${receipt.index.status}`,
		...(receipt.request_id ? [`request_id=${receipt.request_id}`] : []),
		...(receipt.request_state ? [`request=${receipt.request_state}`] : []),
	].join("\n");
}

export async function runArtifactCommand(
	action: string,
	args: string[],
	projectRoot: string = process.cwd(),
	io: CommandIo = DEFAULT_IO,
	operationContext: OperationContext = defaultOperationContext(),
): Promise<number> {
	assertAdmittedOperationContext(operationContext);
	const jsonRequested = args.some((arg) => arg === "--json" || arg === "-j");
	const requestedAction = action || "save";
	if (requestedAction !== "save" && requestedAction !== "work")
		throw new Error(`Unknown artifact action: ${requestedAction}`);
	if (requestedAction === "save" && !isActionAllowed(operationContext, POLICY))
		throw new Error("artifact save is not allowed for this caller");
	try {
		if (requestedAction === "work")
			return runRecordWork(projectRoot, args, io, operationContext);
		const isJsonFlag = (arg: string) => arg === "-j" || arg === "--json";
		const modeIndex = args.findIndex((arg) => !isJsonFlag(arg));
		const modeArgs = args.slice(modeIndex);
		if (modeArgs[0] === "--pending") {
			const pendingArgs = modeArgs.slice(1).filter((arg) => !isJsonFlag(arg));
			const [flag, cursor] = pendingArgs;
			if (
				pendingArgs.length !== 0 &&
				(pendingArgs.length !== 2 || flag !== "--after" || !cursor)
			)
				throw new Error(
					"use artifact save --pending [--after <cursor>] [--json]",
				);
			const result = pendingArtifacts(projectRoot, cursor);
			io.stdout(
				jsonRequested
					? stringifyEnvelope(
							envelopeOk(result, { action: "artifact.pending" }),
						)
					: [
							`pending captures: ${result.pending.length}; coverage=${result.coverage}${result.skipped_markers ? `; unreadable markers skipped=${result.skipped_markers}` : ""}`,
							...result.pending.map(
								(r) =>
									`${r.request_id} ${r.owner.kind}:${r.owner.id} ${r.artifact_id}`,
							),
							...(result.next_cursor
								? [
										`Continue with: afol artifact save --pending --after ${result.next_cursor}`,
									]
								: []),
						].join("\n"),
			);
			return 0;
		}
		if (modeArgs[0] === "--recover") {
			const [, requestId, ...flags] = modeArgs;
			if (!requestId || !flags.every(isJsonFlag))
				throw new Error("use artifact save --recover <request-id> [--json]");
			const receipt = recoverArtifact(projectRoot, requestId);
			io.stdout(
				modeIndex > 0 || flags.length > 0
					? stringifyEnvelope(envelopeOk(receipt, POLICY))
					: formatReceipt(receipt),
			);
			return 0;
		}
		const parsed = parseSaveArgs(args);
		if (parsed.kind === undefined)
			throw new Error("artifact save requires --kind <kind>");
		if (parsed.sessions.length > 1 || parsed.records.length > 1)
			throw new Error(
				"use at most one of --session, --record, or --standalone",
			);
		const receipt = saveArtifact({
			root: projectRoot,
			kind: parsed.kind,
			...(parsed.text !== undefined ? { text: parsed.text } : {}),
			...(parsed.file !== undefined ? { file: parsed.file } : {}),
			...(parsed.sourceDigest !== undefined
				? { expectedSourceDigest: parsed.sourceDigest }
				: {}),
			...(parsed.title !== undefined ? { title: parsed.title } : {}),
			...(parsed.sessions.length === 1 ? { session: parsed.sessions[0] } : {}),
			...(parsed.records.length === 1 ? { record: parsed.records[0] } : {}),
			...(parsed.standalone ? { standalone: true } : {}),
			...(process.env.AFOL_SESSION?.trim()
				? { envSession: process.env.AFOL_SESSION.trim() }
				: {}),
			...(parsed.requestId !== undefined
				? { requestId: parsed.requestId }
				: {}),
		});
		io.stdout(
			parsed.json
				? stringifyEnvelope(envelopeOk(receipt, POLICY))
				: formatReceipt(receipt),
		);
		return 0;
	} catch (error) {
		const message = (error as Error).message;
		const fallbackCode =
			requestedAction === "work"
				? "ARTIFACT_WORK_FAILED"
				: "ARTIFACT_SAVE_FAILED";
		const code = error instanceof ArtifactSaveError ? error.code : fallbackCode;
		if (jsonRequested) {
			io.stdout(
				stringifyEnvelope(
					envelopeErr(code, message, {
						action: `artifact.${requestedAction}`,
						exitCode: 2,
					}),
				),
			);
		} else {
			io.stderr(`err ${code} ${message}`);
		}
		return 2;
	}
}
