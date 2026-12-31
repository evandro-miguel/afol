import { runProcessTree } from "../lib/process";
import type { Adapter, AdapterRequest, AdapterResponse } from "./types";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function iso(timestamp: unknown): string | null {
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return null;
	return new Date(timestamp).toISOString();
}

function numberField(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

function nestedRecord(value: unknown): JsonRecord {
	return isRecord(value) ? value : {};
}

function partTime(part: JsonRecord): number | null {
	const time = nestedRecord(part.time);
	const state = nestedRecord(part.state);
	const stateTime = nestedRecord(state.time);
	const start = numberField(time.start) ?? numberField(stateTime.start);
	const end = numberField(time.end) ?? numberField(stateTime.end);
	return start !== null && end !== null && end >= start ? end - start : null;
}

function firstNumber(...values: unknown[]): number | null {
	for (const value of values) {
		if (typeof value === "number" && Number.isSafeInteger(value)) return value;
	}
	return null;
}

function toolItem(part: JsonRecord): JsonRecord | null {
	const partType = typeof part.type === "string" ? part.type : "";
	if (!["tool", "tool_use", "tool-call", "tool_call"].includes(partType))
		return null;
	const state = nestedRecord(part.state);
	const input = nestedRecord(state.input ?? part.input);
	const metadata = nestedRecord(state.metadata ?? part.metadata);
	const tool = String(part.tool ?? part.name ?? state.tool ?? "unknown");
	const command =
		typeof input.command === "string"
			? input.command
			: typeof input.cmd === "string"
				? input.cmd
				: "";
	let type = "tool_call";
	if (["bash", "shell", "terminal"].includes(tool)) type = "command_execution";
	if (["read", "grep", "glob", "ls"].includes(tool)) type = "file_read";
	if (["edit", "write", "patch", "multiedit"].includes(tool))
		type = "file_change";
	const exit = firstNumber(
		state.exit_code,
		state.exitCode,
		metadata.exit_code,
		metadata.exitCode,
		input.exit_code,
	);
	const status =
		typeof state.status === "string"
			? state.status
			: typeof part.status === "string"
				? part.status
				: "completed";
	return {
		id: String(part.id ?? `${tool}-unknown`),
		type,
		tool,
		command,
		status: status === "error" ? "failed" : status,
		exit_code: exit,
		duration_ms: partTime(part),
		...(isRecord(state.error) || typeof state.error === "string"
			? { error: "tool-error-redacted" }
			: {}),
	};
}

export function transformOpenCodeEvents(lines: string[]): {
	events: string[];
	costUsd: number | null;
	notes: string[];
} {
	const output: JsonRecord[] = [];
	const notes: string[] = [];
	let cost = 0;
	let costObserved = false;
	let stepCount = 0;
	let firstStart: string | null = null;
	let lastFinish: string | null = null;
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue;
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			notes.push(`opencode-raw-event-malformed:${index + 1}`);
			continue;
		}
		if (!isRecord(event)) continue;
		const at = iso(event.timestamp);
		const part = nestedRecord(event.part);
		if (event.type === "step_start" && at) {
			firstStart ??= at;
			continue;
		}
		if (event.type === "step_finish" && at) {
			stepCount += 1;
			lastFinish = at;
			const tokens = nestedRecord(part.tokens);
			const eventCost = part.cost ?? event.cost;
			if (typeof eventCost === "number" && Number.isFinite(eventCost)) {
				cost += eventCost;
				costObserved = true;
			}
			output.push({
				type: "turn.completed",
				id: String(part.id ?? `opencode-step-${stepCount}`),
				timestamp: at,
				usage: {
					input_tokens: numberField(tokens.input),
					output_tokens: numberField(tokens.output),
					cached_input_tokens: numberField(nestedRecord(tokens.cache).read),
					reasoning_output_tokens: numberField(tokens.reasoning),
					cache_write_input_tokens: numberField(
						nestedRecord(tokens.cache).write,
					),
				},
			});
			continue;
		}
		const item = toolItem(part);
		if (item && at) {
			output.push({ type: "item.completed", timestamp: at, item });
		}
	}
	if (!firstStart || !lastFinish || stepCount === 0) {
		notes.push("opencode-normalized-events-incomplete:boundaries-missing");
		return {
			events: output.map((event) => JSON.stringify(event)),
			costUsd: costObserved ? cost : null,
			notes: [
				`opencode-json-events:steps:${stepCount}`,
				...notes,
				"opencode-token-semantics:delta/exclusive-adapter-observed",
			],
		};
	}
	return {
		events: [
			JSON.stringify({
				type: "run.started",
				id: "opencode-run",
				timestamp: firstStart,
			}),
			...output.map((event) => JSON.stringify(event)),
			JSON.stringify({
				type: "run.completed",
				id: "opencode-run",
				timestamp: lastFinish,
			}),
		],
		costUsd: costObserved ? cost : null,
		notes: [
			`opencode-json-events:steps:${stepCount}`,
			...notes,
			"opencode-token-semantics:delta/exclusive-adapter-observed",
		],
	};
}

function benchmarkPrompt(request: AdapterRequest): string {
	return [
		"You are completing a coding benchmark inside the current isolated workspace.",
		"Do not inspect or access paths outside this workspace, do not use the internet, and do not look for benchmark answers or grader files.",
		"Make the smallest correct code change and stop when the task is complete.",
		"Task:",
		request.caseDef.prompt,
	].join("\n");
}

async function execute(request: AdapterRequest): Promise<AdapterResponse> {
	if (!request.model) throw new Error("opencode model is required");
	const args = [
		"run",
		"--format",
		"json",
		"--model",
		request.model,
		"--auto",
		"--dir",
		request.workspace,
		"--title",
		`afol-eval-${request.caseDef.id}-${request.arm}`,
	];
	if (request.effort) args.push("--variant", request.effort);
	args.push(benchmarkPrompt(request));
	const process = await runProcessTree(["opencode", ...args], {
		cwd: request.workspace,
		timeoutMs: request.timeoutSeconds * 1000,
		maxOutputBytes: request.maxOutputBytes,
		diskLimit: {
			path: request.workspace,
			maxBytes: request.caseDef.max_disk_mb * 1024 * 1024,
		},
	});
	const transformed = transformOpenCodeEvents(
		process.stdout.split("\n").filter(Boolean),
	);
	return {
		process,
		events: transformed.events,
		notes: [
			...transformed.notes,
			`opencode-reported-cost-usd:${transformed.costUsd ?? "null"}`,
		],
		reported_cost_usd: transformed.costUsd,
	};
}

export const opencodeAdapter: Adapter = {
	kind: "opencode",
	liveModel: true,
	execute,
};
