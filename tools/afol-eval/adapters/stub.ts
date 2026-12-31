import { join } from "node:path";
import { overlayDirectoryLocked } from "../lib/fsutil";
import { EVAL_ROOT } from "../lib/manifest";
import type { ProcessObservation } from "../lib/types";
import type { Adapter, AdapterRequest, AdapterResponse } from "./types";

function syntheticProcess(wallClockMs: number): ProcessObservation {
	return {
		exit_code: 0,
		signal: null,
		timed_out: false,
		output_capped: false,
		disk_capped: false,
		wall_clock_ms: wallClockMs,
		stdout: "",
		stderr: "",
		spawn_error: null,
		cpu_seconds: null,
		max_rss_bytes: null,
		process_group_reaped: true,
		orphan_processes_detected: false,
	};
}

function iso(offsetMs: number): string {
	return new Date(Date.UTC(2026, 0, 1, 0, 0, 0, 0) + offsetMs).toISOString();
}

export function deterministicEvents(
	request: AdapterRequest,
	durationMs: number,
): string[] {
	const action =
		request.control === "positive"
			? "apply-positive-control"
			: request.control === "negative"
				? "apply-negative-control"
				: "no-control-mutation";
	const events = [
		{
			type: "run.started",
			id: "stub-run",
			timestamp: iso(0),
		},
		{
			type: "item.started",
			timestamp: iso(0),
			item: {
				id: "stub-control-1",
				type: "command_execution",
				command: `afol-eval-stub ${action}`,
			},
		},
		{
			type: "item.completed",
			timestamp: iso(durationMs),
			item: {
				id: "stub-control-1",
				type: "command_execution",
				command: `afol-eval-stub ${action}`,
				status: "completed",
				exit_code: 0,
				duration_ms: durationMs,
			},
		},
		{
			type: "turn.completed",
			id: "stub-turn",
			timestamp: iso(durationMs),
			usage: {
				input_tokens: 0,
				output_tokens: 0,
				cached_input_tokens: 0,
				reasoning_output_tokens: 0,
				cache_write_input_tokens: 0,
			},
		},
		{
			type: "run.completed",
			id: "stub-run",
			timestamp: iso(durationMs),
		},
	];
	return events.map((event) => JSON.stringify(event));
}

async function execute(request: AdapterRequest): Promise<AdapterResponse> {
	const startedAt = performance.now();
	const notes = [
		"deterministic-stub:not-a-model-or-provider-result",
		`stub-control:${request.control}`,
	];
	if (request.control !== "none") {
		const control = request.caseDef.controls[request.control];
		if (!control) throw new Error(`missing ${request.control} control`);
		overlayDirectoryLocked(
			join(EVAL_ROOT, control.path),
			request.workspace,
			control,
		);
	}
	const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
	return {
		process: syntheticProcess(durationMs),
		events: deterministicEvents(request, durationMs),
		notes,
	};
}

export const stubAdapter: Adapter = {
	kind: "stub",
	liveModel: false,
	execute,
};
