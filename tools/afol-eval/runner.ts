import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEventStream } from "../../cli/services/benchmark/metrics";
import type { EventStreamProfile } from "../../cli/services/benchmark/types";
import { opencodeAdapter } from "./adapters/opencode";
import { stubAdapter } from "./adapters/stub";
import type { Adapter } from "./adapters/types";
import { metricCapViolations } from "./lib/caps";
import {
	copyDirectoryLocked,
	directorySizeBytes,
	overlayDirectoryLocked,
	sha256Bytes,
	sha256File,
	writeJson,
} from "./lib/fsutil";
import {
	EVAL_ROOT,
	findCase,
	findProfile,
	loadManifest,
	manifestMismatch,
} from "./lib/manifest";
import { runProcessTree } from "./lib/process";
import type {
	AdapterKind,
	ControlKind,
	EvalCase,
	EvalProfile,
	RunSummary,
	TreatmentArm,
	TrialRecord,
	TrialStatus,
} from "./lib/types";
import { writeRunArtifacts } from "./report";

type Options = {
	profile: string;
	adapter: AdapterKind;
	control: ControlKind;
	execute: boolean;
	lockCheck: boolean;
	runId: string | null;
	outDir: string | null;
	model: string | null;
	effort: string | null;
	budgetUsd: number | null;
	maxTokens: number | null;
	seed: string | null;
	allowLiveFreeModel: boolean;
	json: boolean;
};

function parseOptions(args: string[]): Options {
	const options: Options = {
		profile: "smoke",
		adapter: "stub",
		control: "positive",
		execute: false,
		lockCheck: false,
		runId: null,
		outDir: null,
		model: null,
		effort: null,
		budgetUsd: null,
		maxTokens: null,
		seed: null,
		allowLiveFreeModel: false,
		json: true,
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		const take = (name: string): string => {
			const value = args[index + 1];
			if (!value || value.startsWith("--"))
				throw new Error(`missing value for ${name}`);
			index += 1;
			return value;
		};
		switch (arg) {
			case "--plan":
				options.execute = false;
				break;
			case "--execute":
				options.execute = true;
				break;
			case "--lock-check":
				options.lockCheck = true;
				break;
			case "--profile":
				options.profile = take("--profile");
				break;
			case "--adapter":
				options.adapter = take("--adapter") as AdapterKind;
				break;
			case "--control":
				options.control = take("--control") as ControlKind;
				break;
			case "--run-id":
				options.runId = take("--run-id");
				break;
			case "--out-dir":
				options.outDir = take("--out-dir");
				break;
			case "--model":
				options.model = take("--model");
				break;
			case "--effort":
				options.effort = take("--effort");
				break;
			case "--budget-usd":
				options.budgetUsd = Number.parseFloat(take("--budget-usd"));
				break;
			case "--max-tokens":
				options.maxTokens = Number.parseInt(take("--max-tokens"), 10);
				break;
			case "--seed":
				options.seed = take("--seed");
				break;
			case "--allow-live-free-model":
				options.allowLiveFreeModel = true;
				break;
			case "--json":
				options.json = true;
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}
	if (!["stub", "opencode"].includes(options.adapter))
		throw new Error(`unsupported adapter: ${options.adapter}`);
	if (!["positive", "negative", "none"].includes(options.control))
		throw new Error(`unsupported control: ${options.control}`);
	return options;
}

function defaultRunId(
	profile: string,
	adapter: string,
	control: string,
): string {
	const stamp = new Date()
		.toISOString()
		.replaceAll(":", "")
		.replaceAll("-", "")
		.replace(/\..*Z$/, "Z");
	return `${stamp}-${profile}-${adapter}-${control}`;
}

function liveModelReason(options: Options): string {
	if (options.adapter === "stub")
		return "deterministic stub control execution; no provider or model was invoked";
	return "live A/B not run in this command unless an explicitly free authorized model and operator approval are supplied";
}

function buildPlan(
	profile: EvalProfile,
	cases: EvalCase[],
	options: Options,
): Record<string, unknown> {
	const trials = cases.length * profile.arms.length * profile.repetitions;
	return {
		schema_version: "afol_eval_plan_v1",
		dry_run: !options.execute,
		zero_model_cost: options.adapter === "stub" || !options.execute,
		live_model_comparison: options.adapter === "opencode",
		live_model_reason:
			options.adapter === "opencode"
				? `live opencode run with ${options.model}; provider-reported usage, free-model prerequisite asserted by command flags`
				: liveModelReason(options),
		profile: {
			id: profile.id,
			description: profile.description,
			repetitions: profile.repetitions,
			arms: profile.arms,
		},
		task_count: cases.length,
		trial_count: trials,
		case_ids: cases.map((entry) => entry.id),
		budgets: {
			trial_timeout_seconds: profile.trial_timeout_seconds,
			max_parallel: profile.max_parallel,
			max_disk_mb_per_trial: Math.max(
				...cases.map((entry) => entry.max_disk_mb),
			),
			max_output_kb_per_trial: Math.max(
				...cases.map((entry) => entry.max_output_kb),
			),
			max_events_per_trial: Math.max(...cases.map((entry) => entry.max_events)),
			max_total_tokens_per_trial: Math.max(
				...cases.map((entry) => entry.max_total_tokens),
			),
			max_tool_calls_per_trial: Math.max(
				...cases.map((entry) => entry.max_tool_calls),
			),
			max_tokens_requested: options.maxTokens,
			budget_usd_requested: options.budgetUsd,
		},
		enforcement: {
			seeded_treatment_order_randomization: true,
			fixture_hash_preflight: true,
			independent_grader_process: true,
			protected_file_hashes: true,
			whole_process_wall_timeout: true,
			process_group_termination:
				"enforced for descendants remaining in the harness process group",
			output_cap: true,
			disk_cap: true,
			provider_token_cap:
				options.adapter === "stub"
					? "not-applicable-zero-provider-calls"
					: "not-enforceable-by-opencode-cli; refusal required for paid execution",
			provider_request_cap:
				options.adapter === "stub"
					? "not-applicable-zero-provider-calls"
					: "not-enforceable; one CLI invocation is capped by wall timeout only",
		},
		reproducible_commands: {
			plan: "bun run tools/afol-eval/runner.ts --plan --profile smoke",
			stub_positive:
				"bun run tools/afol-eval/runner.ts --profile smoke --execute --adapter stub --control positive --run-id <run-id> [--seed <hex>]",
			stub_negative:
				"bun run tools/afol-eval/runner.ts --profile smoke --execute --adapter stub --control negative --run-id <run-id> [--seed <hex>]",
		},
	};
}

function protectedBaseline(workspace: string, paths: string[]) {
	return paths.map((path) => {
		const absolute = join(workspace, path);
		if (!existsSync(absolute)) return { path, sha256: null, bytes: null };
		return {
			path,
			sha256: sha256File(absolute),
			bytes: readFileSync(absolute).byteLength,
		};
	});
}

function eventProfile(adapterKind: AdapterKind): EventStreamProfile {
	return {
		harness: adapterKind === "stub" ? "afol-eval-stub" : "opencode",
		version: adapterKind === "stub" ? "1.0.0" : "1.19.6",
		format: "codex-exec-v1",
		usage_mode: "delta",
		token_details: adapterKind === "opencode" ? "exclusive" : "included",
	};
}

function redact(text: string): string {
	let output = text;
	for (const [key, value] of Object.entries(process.env)) {
		if (
			/(token|secret|password|credential|api[_-]?key|auth)/i.test(key) &&
			value &&
			value.length >= 8
		) {
			output = output.split(value).join("[redacted]");
		}
	}
	return output
		.replace(/(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,})/g, "[redacted]")
		.replace(/\/home\/[A-Za-z0-9._-]+\//g, "[home]/")
		.replace(/\/Users\/[A-Za-z0-9._-]+\//g, "[home]/");
}

function hashOrNull(path: string): string | null {
	return existsSync(path) ? sha256File(path) : null;
}

async function gradeWorkspace(
	caseDef: EvalCase,
	workspace: string,
	trialDir: string,
	control: ControlKind,
	arm: TreatmentArm,
	baseline: ReturnType<typeof protectedBaseline>,
): Promise<{
	grading: TrialRecord["grading"];
	wallMs: number;
	notes: string[];
	infrastructure: boolean;
}> {
	const requestPath = join(trialDir, "grade-request.json");
	const resultPath = join(trialDir, "grade-result.json");
	const gradeRequest = {
		workspace,
		artifact_paths: caseDef.artifact_paths,
		protected_baseline: baseline,
		control,
		arm,
		grader_spec_path: join(EVAL_ROOT, caseDef.grader.spec),
	};
	writeJson(requestPath, gradeRequest);
	const startedAt = performance.now();
	const result = await runProcessTree(
		[
			"bun",
			join(EVAL_ROOT, caseDef.grader.entry),
			"--request",
			requestPath,
			"--result",
			resultPath,
		],
		{
			cwd: EVAL_ROOT,
			timeoutMs: 30_000,
			maxOutputBytes: 256 * 1024,
		},
	);
	const wallMs = Math.max(0, Math.round(performance.now() - startedAt));
	writeJson(
		requestPath,
		JSON.parse(redact(JSON.stringify(gradeRequest))) as unknown,
	);
	const notes: string[] = [];
	if (!existsSync(resultPath)) {
		return {
			grading: null,
			wallMs,
			notes: [
				`grader-result-missing:${result.timed_out ? "timeout" : (result.spawn_error ?? `exit:${result.exit_code ?? "null"}`)}`,
			],
			infrastructure: true,
		};
	}
	try {
		const grading = JSON.parse(
			readFileSync(resultPath, "utf8"),
		) as TrialRecord["grading"];
		if (result.timed_out) {
			notes.push("grader-timeout-after-result");
			return { grading, wallMs, notes, infrastructure: true };
		}
		return { grading, wallMs, notes, infrastructure: false };
	} catch (error) {
		return {
			grading: null,
			wallMs,
			notes: [`grader-result-invalid:${(error as Error).message}`],
			infrastructure: true,
		};
	}
}

type AfolRuntime = {
	bundlePath: string;
	guidePath: string;
	sha256: string;
};

function commandOutput(argv: string[], cwd: string): string | null {
	try {
		const command = argv[0];
		if (!command) return null;
		return execFileSync(command, argv.slice(1), {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		}).trim();
	} catch {
		return null;
	}
}

async function prepareAfolRuntime(runDir: string): Promise<AfolRuntime> {
	const runtimeDir = join(runDir, "runtime");
	mkdirSync(runtimeDir, { recursive: true });
	const bundlePath = join(runtimeDir, "afol");
	const repoRoot = resolve(EVAL_ROOT, "..", "..");
	const result = await runProcessTree(
		["bun", "build", "cli/main.ts", "--target=bun", "--outfile", bundlePath],
		{
			cwd: repoRoot,
			timeoutMs: 30_000,
			maxOutputBytes: 256 * 1024,
			diskLimit: { path: runtimeDir, maxBytes: 16 * 1024 * 1024 },
		},
	);
	if (!existsSync(bundlePath) || result.exit_code !== 0 || result.timed_out)
		throw new Error(
			`afol-runtime-build-failed:${result.timed_out ? "timeout" : (result.spawn_error ?? `exit:${result.exit_code ?? "null"}`)}`,
		);
	const guidePath = resolve(repoRoot, "src/project-template/AGENTS.md");
	const sha256 = sha256Bytes(
		`${sha256File(bundlePath)}\0${sha256File(guidePath)}\0afol-runtime-v1`,
	);
	return { bundlePath, guidePath, sha256 };
}

function hasGitAncestor(path: string): boolean {
	let current = resolve(path);
	for (;;) {
		if (existsSync(join(current, ".git"))) return true;
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

async function executeTrial(input: {
	runId: string;
	caseDef: EvalCase;
	profile: EvalProfile;
	adapter: Adapter;
	arm: TreatmentArm;
	repetition: number;
	control: ControlKind;
	runDir: string;
	options: Options;
	afolRuntime: AfolRuntime;
}): Promise<TrialRecord> {
	const { caseDef, arm, repetition, control, runId, options } = input;
	const trialId = `${caseDef.id.toLowerCase()}-${arm}-r${repetition}`;
	const trialDir = join(input.runDir, "trials", trialId);
	const workspace = join(trialDir, "workspace");
	const executionWorkspace = mkdtempSync(
		join(tmpdir(), `afol-eval-${trialId}-`),
	);
	if (hasGitAncestor(executionWorkspace))
		throw new Error(
			`execution workspace must be outside every git checkout: ${executionWorkspace}`,
		);
	const totalStarted = performance.now();
	const notes: string[] = ["execution-workspace-isolated-outside-git:true"];
	copyDirectoryLocked(
		join(EVAL_ROOT, caseDef.fixture.path),
		executionWorkspace,
		caseDef.fixture,
	);
	mkdirSync(trialDir, { recursive: true });
	let infrastructure = false;
	if (arm === "afol") {
		const cliMain = resolve(EVAL_ROOT, "..", "..", "cli", "main.ts");
		const install = await runProcessTree(["bun", cliMain, "init"], {
			cwd: executionWorkspace,
			timeoutMs: 30_000,
			maxOutputBytes: 256 * 1024,
			diskLimit: {
				path: executionWorkspace,
				maxBytes: caseDef.max_disk_mb * 1024 * 1024,
			},
		});
		Bun.write(join(trialDir, "afol-init.stdout.txt"), redact(install.stdout));
		Bun.write(join(trialDir, "afol-init.stderr.txt"), redact(install.stderr));
		if (
			install.exit_code !== 0 ||
			install.timed_out ||
			install.output_capped ||
			install.disk_capped ||
			!existsSync(join(executionWorkspace, ".afol", "config.json"))
		) {
			infrastructure = true;
			notes.push(
				`afol-install-failed:${install.timed_out ? "timeout" : (install.spawn_error ?? `exit:${install.exit_code ?? "null"}`)}`,
			);
		} else {
			const configPath = join(executionWorkspace, ".afol", "config.json");
			const config = JSON.parse(readFileSync(configPath, "utf8")) as {
				project?: { id?: string };
			};
			const hex = sha256Bytes(`afol-eval-project:${caseDef.id}:${arm}`);
			if (config.project) {
				config.project.id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
				writeJson(configPath, config);
			}
			notes.push("afol-install:initialized");
		}
		copyFileSync(
			input.afolRuntime.bundlePath,
			join(executionWorkspace, "afol"),
		);
		copyFileSync(
			input.afolRuntime.guidePath,
			join(executionWorkspace, "AGENTS.md"),
		);
	}
	const treatment = caseDef.treatments[arm];
	if (treatment) {
		overlayDirectoryLocked(
			join(EVAL_ROOT, treatment.path),
			executionWorkspace,
			treatment,
		);
	} else {
		notes.push(`treatment-overlay-missing:${arm}`);
	}
	const setupMs = Math.max(0, Math.round(performance.now() - totalStarted));
	const diskBefore = directorySizeBytes(executionWorkspace);
	const baseline = protectedBaseline(
		executionWorkspace,
		caseDef.protected_paths,
	);
	let execution: Awaited<ReturnType<Adapter["execute"]>> | null = null;
	try {
		if (infrastructure) throw new Error("treatment-setup-incomplete");
		execution = await input.adapter.execute({
			caseDef,
			workspace: executionWorkspace,
			trialDir,
			arm,
			control,
			timeoutSeconds: Math.min(
				caseDef.timeout_seconds,
				input.profile.trial_timeout_seconds,
			),
			maxOutputBytes: caseDef.max_output_kb * 1024,
			model: options.model,
			effort: options.effort,
		});
	} catch (error) {
		infrastructure = true;
		notes.push(`adapter-infrastructure:${(error as Error).message}`);
	}
	if (execution) notes.push(...execution.notes);
	const events = execution?.events ?? [];
	if (events.length > caseDef.max_events)
		notes.push(`event-cap-exceeded:${events.length}>${caseDef.max_events}`);
	const eventsPath = join(trialDir, "events.jsonl");
	Bun.write(eventsPath, `${events.map(redact).join("\n")}\n`);
	const stdoutPath = join(trialDir, "adapter.stdout.redacted.txt");
	const stderrPath = join(trialDir, "adapter.stderr.redacted.txt");
	Bun.write(stdoutPath, redact(execution?.process.stdout ?? ""));
	Bun.write(stderrPath, redact(execution?.process.stderr ?? ""));
	let metrics: unknown = null;
	try {
		metrics = parseEventStream(events, eventProfile(input.adapter.kind));
		if (
			notes.includes("opencode-normalized-events-incomplete:boundaries-missing")
		)
			metrics = null;
	} catch (error) {
		infrastructure = true;
		notes.push(`metrics-normalization-failed:${(error as Error).message}`);
	}
	const metricCaps = metricCapViolations(metrics, {
		maxTotalTokens: options.maxTokens
			? Math.min(caseDef.max_total_tokens, options.maxTokens)
			: caseDef.max_total_tokens,
		maxToolCalls: caseDef.max_tool_calls,
	});
	notes.push(...metricCaps);
	const diskAfter = directorySizeBytes(executionWorkspace);
	try {
		copyDirectoryLocked(executionWorkspace, workspace);
	} catch (error) {
		infrastructure = true;
		notes.push(`workspace-evidence-copy-failed:${(error as Error).message}`);
	} finally {
		rmSync(executionWorkspace, { recursive: true, force: true });
	}
	const grade = await gradeWorkspace(
		caseDef,
		workspace,
		trialDir,
		control,
		arm,
		baseline,
	);
	notes.push(...grade.notes);
	infrastructure ||= grade.infrastructure;
	const diskDelta = diskAfter - diskBefore;
	const outputBytes =
		(execution?.process.stdout.length ?? 0) +
		(execution?.process.stderr.length ?? 0);
	let status: TrialStatus = "failed";
	if (
		infrastructure ||
		notes.includes("opencode-free-usage-limit-reached:true")
	)
		status = "infrastructure_error";
	else if (execution?.process.timed_out) status = "timeout";
	else if (
		execution?.process.output_capped ||
		execution?.process.disk_capped ||
		metricCaps.length > 0 ||
		events.length > caseDef.max_events ||
		diskAfter > caseDef.max_disk_mb * 1024 * 1024
	)
		status = "cap_exceeded";
	else if (grade.grading?.pass) status = "passed";
	if (
		!execution?.process.process_group_reaped ||
		execution?.process.orphan_processes_detected
	) {
		notes.push(
			execution?.process.orphan_processes_detected
				? "orphan-processes-detected-and-killed"
				: "process-group-not-reaped",
		);
		if (status === "passed") status = "infrastructure_error";
	}
	const totalWallMs = Math.max(0, Math.round(performance.now() - totalStarted));
	const failureClass: TrialRecord["failure_class"] =
		status === "passed"
			? "none"
			: status === "infrastructure_error"
				? "infrastructure"
				: control === "negative"
					? "control"
					: "agent";
	const violations = grade.grading?.protected_violations ?? [];
	return {
		schema_version: "afol_eval_trial_v1",
		run_id: runId,
		trial_id: trialId,
		case_id: caseDef.id,
		case_version: caseDef.version,
		category: caseDef.category,
		arm,
		repetition,
		control,
		adapter: {
			kind: input.adapter.kind,
			model: input.adapter.liveModel ? options.model : null,
			effort: input.adapter.liveModel ? options.effort : null,
			is_deterministic_stub: input.adapter.kind === "stub",
			live_model: input.adapter.liveModel,
		},
		prompt_sha256: caseDef.prompt_sha256,
		fixture_sha256: caseDef.fixture.sha256,
		afol_runtime_sha256: arm === "afol" ? input.afolRuntime.sha256 : null,
		treatment_sha256: treatment?.sha256 ?? null,
		control_sha256:
			control === "none" ? null : (caseDef.controls[control]?.sha256 ?? null),
		status,
		failure_class: failureClass,
		timing: {
			setup_ms: setupMs,
			execution_wall_ms: execution?.process.wall_clock_ms ?? null,
			grading_wall_ms: grade.wallMs,
			total_wall_ms: totalWallMs,
		},
		resources: {
			cpu_seconds: execution?.process.cpu_seconds ?? null,
			max_rss_bytes: execution?.process.max_rss_bytes ?? null,
			disk_bytes_before: diskBefore,
			disk_bytes_after: diskAfter,
			disk_bytes_delta: diskDelta,
			output_bytes: outputBytes,
			reported_cost_usd: execution?.reported_cost_usd ?? null,
		},
		metrics,
		grading: grade.grading,
		protected_violations: violations,
		notes,
		raw_evidence: {
			events_path: "events.jsonl",
			events_sha256: hashOrNull(eventsPath),
			adapter_stdout_sha256: hashOrNull(stdoutPath),
			adapter_stderr_sha256: hashOrNull(stderrPath),
		},
	};
}

function treatmentOrder(
	seed: string,
	caseId: string,
	repetition: number,
): TreatmentArm[] {
	const material = `${seed}:${caseId}:${repetition}`;
	let hash = 2166136261;
	for (let index = 0; index < material.length; index += 1) {
		hash ^= material.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return hash % 2 === 0 ? ["vanilla", "afol"] : ["afol", "vanilla"];
}

function summarize(
	runId: string,
	profile: EvalProfile,
	options: Options,
	trials: TrialRecord[],
	notes: string[],
	seed: string,
	provenance: {
		harness_revision: string | null;
		harness_dirty: boolean | null;
		opencode_version: string | null;
	},
): RunSummary {
	const perArm = Object.fromEntries(
		profile.arms.map((arm) => {
			const rows = trials.filter((trial) => trial.arm === arm);
			const tokenValues = rows.map((trial) => {
				const metrics = trial.metrics as {
					tokens?: { total?: number | null };
				} | null;
				return metrics?.tokens?.total ?? null;
			});
			return [
				arm,
				{
					trials: rows.length,
					passed: rows.filter((trial) => trial.status === "passed").length,
					pass_rate:
						rows.length === 0
							? null
							: rows.filter((trial) => trial.status === "passed").length /
								rows.length,
					tokens_total: tokenValues.every((value) => value !== null)
						? tokenValues.reduce<number>((sum, value) => sum + (value ?? 0), 0)
						: null,
					wall_ms_total: rows.reduce(
						(sum, trial) => sum + trial.timing.total_wall_ms,
						0,
					),
				},
			];
		}),
	) as RunSummary["per_arm"];
	return {
		schema_version: "afol_eval_run_v1",
		run_id: runId,
		created_at: new Date().toISOString(),
		manifest_id: "afol-agent-eval-2026-12-31-v1",
		harness_revision: provenance.harness_revision,
		harness_dirty: provenance.harness_dirty,
		opencode_version: provenance.opencode_version,
		profile: profile.id,
		adapter: options.adapter,
		control: options.control,
		treatment_order_seed: seed,
		live_model_comparison: options.adapter === "opencode",
		live_model_reason:
			options.adapter === "opencode"
				? `live opencode run with ${options.model}; provider-reported usage, free-model prerequisite asserted by command flags`
				: liveModelReason(options),
		total_trials: trials.length,
		passed: trials.filter((trial) => trial.status === "passed").length,
		failed: trials.filter((trial) => trial.status === "failed").length,
		infrastructure_errors: trials.filter(
			(trial) => trial.status === "infrastructure_error",
		).length,
		cap_exceeded: trials.filter((trial) => trial.status === "cap_exceeded")
			.length,
		timeouts: trials.filter((trial) => trial.status === "timeout").length,
		per_arm: perArm,
		notes,
	};
}

function assertLiveAllowed(options: Options): void {
	if (options.adapter === "stub") return;
	if (!options.allowLiveFreeModel)
		throw new Error(
			"live execution refused: pass --allow-live-free-model only for an authorized free model",
		);
	if (!options.model?.endsWith("-free"))
		throw new Error("live execution refused: model id must end in -free");
	if (options.budgetUsd !== 0)
		throw new Error("live execution refused: --budget-usd 0 is required");
	if (!options.maxTokens || options.maxTokens <= 0)
		throw new Error(
			"live execution refused: explicit --max-tokens is required",
		);
	if (options.control !== "none")
		throw new Error(
			"live execution requires --control none; controls are stub-only",
		);
}

async function main(): Promise<void> {
	const options = parseOptions(process.argv.slice(2));
	const manifest = loadManifest();
	const stale = manifestMismatch(manifest);
	const profile = findProfile(manifest, options.profile);
	const cases = profile.case_ids.map((id) => findCase(manifest, id));
	if (options.lockCheck) {
		if (stale.length > 0) throw new Error(stale.join("\n"));
		console.log(
			JSON.stringify({ ok: true, manifest_id: manifest.manifest_id }),
		);
		return;
	}
	if (!options.execute) {
		console.log(JSON.stringify(buildPlan(profile, cases, options), null, 2));
		return;
	}
	if (stale.length > 0) throw new Error(stale.join("\n"));
	assertLiveAllowed(options);
	const adapter =
		options.adapter === "opencode" ? opencodeAdapter : stubAdapter;
	const runId =
		options.runId ?? defaultRunId(profile.id, options.adapter, options.control);
	const outRoot =
		options.outDir ?? join(process.cwd(), ".afol", "tmp", "afol-eval");
	const runDir = resolve(join(outRoot, runId));
	if (existsSync(runDir))
		throw new Error(
			`run directory already exists; refusing overwrite: ${runDir}`,
		);
	const notes: string[] = [];
	if (options.control !== "none" && options.adapter !== "stub")
		notes.push("control-ignored-for-live-adapter");
	const repoRoot = resolve(EVAL_ROOT, "..", "..");
	const provenance = {
		harness_revision: commandOutput(["git", "rev-parse", "HEAD"], repoRoot),
		harness_dirty:
			commandOutput(["git", "status", "--porcelain"], repoRoot) !== "",
		opencode_version:
			options.adapter === "opencode"
				? commandOutput(["opencode", "--version"], repoRoot)
				: null,
	};
	const afolRuntime = await prepareAfolRuntime(runDir);
	const treatmentOrderSeed = options.seed ?? randomBytes(8).toString("hex");
	const trials: TrialRecord[] = [];
	for (const caseId of profile.case_ids) {
		const caseDef = findCase(manifest, caseId);
		for (
			let repetition = 1;
			repetition <= profile.repetitions;
			repetition += 1
		) {
			const arms = treatmentOrder(treatmentOrderSeed, caseId, repetition);
			for (const arm of arms) {
				const trial = await executeTrial({
					runId,
					caseDef,
					profile,
					adapter,
					arm,
					repetition,
					control: options.control,
					runDir,
					options,
					afolRuntime,
				});
				trials.push(trial);
				writeJson(join(runDir, "trials", trial.trial_id, "trial.json"), trial);
			}
		}
	}
	const summary = summarize(
		runId,
		profile,
		options,
		trials,
		notes,
		treatmentOrderSeed,
		provenance,
	);
	await writeRunArtifacts(runDir, summary, trials);
	console.log(
		JSON.stringify(
			{
				run_id: runId,
				run_dir: runDir,
				passed: summary.passed,
				failed: summary.failed,
				infrastructure_errors: summary.infrastructure_errors,
				live_model_comparison: summary.live_model_comparison,
			},
			null,
			2,
		),
	);
	if (summary.infrastructure_errors > 0) process.exitCode = 2;
	else if (
		summary.failed > 0 ||
		summary.cap_exceeded > 0 ||
		summary.timeouts > 0
	)
		process.exitCode = 1;
}

await main();
