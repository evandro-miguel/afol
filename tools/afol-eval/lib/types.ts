export type TreatmentArm = "vanilla" | "afol";
export type ControlKind = "positive" | "negative" | "none";
export type AdapterKind = "stub" | "opencode" | "devin-native";
export type TrialStatus =
	| "passed"
	| "failed"
	| "timeout"
	| "cap_exceeded"
	| "infrastructure_error";

export type FileLock = {
	path: string;
	sha256: string;
	bytes: number;
};

export type DirectoryLock = {
	path: string;
	sha256: string;
	bytes: number;
	file_count: number;
	files: FileLock[];
};

export type EvalCase = {
	id: string;
	version: string;
	category: string;
	prompt: string;
	prompt_sha256: string;
	fixture: DirectoryLock;
	treatments: Partial<Record<TreatmentArm, DirectoryLock>>;
	controls: Partial<Record<"positive" | "negative", DirectoryLock>>;
	protected_paths: string[];
	artifact_paths: string[];
	grader: {
		entry: string;
		entry_sha256: string;
		spec: string;
		spec_sha256: string;
		version: string;
	};
	timeout_seconds: number;
	max_disk_mb: number;
	max_output_kb: number;
	max_events: number;
	max_total_tokens: number;
	max_tool_calls: number;
};

export type EvalProfile = {
	id: string;
	description: string;
	case_ids: string[];
	arms: TreatmentArm[];
	repetitions: number;
	trial_timeout_seconds: number;
	max_parallel: number;
};

export type EvalManifest = {
	schema_version: "afol_eval_manifest_v1";
	manifest_id: string;
	afol_source: {
		repository: string;
		base_revision: string;
	};
	limits: {
		max_events_per_trial: number;
		max_parallel: number;
		max_disk_mb_per_trial: number;
		max_output_kb_per_trial: number;
	};
	profiles: EvalProfile[];
	cases: EvalCase[];
};

export type ProcessObservation = {
	exit_code: number | null;
	signal: string | null;
	timed_out: boolean;
	output_capped: boolean;
	disk_capped: boolean;
	wall_clock_ms: number;
	stdout: string;
	stderr: string;
	spawn_error: string | null;
	cpu_seconds: number | null;
	max_rss_bytes: number | null;
	process_group_reaped: boolean;
	orphan_processes_detected: boolean;
};

export type GradeCheck = {
	id: string;
	status: "passed" | "failed" | "blocked";
	detail: string | null;
};

export type GradeResult = {
	schema_version: "afol_eval_grade_v1";
	grader_version: string;
	status: "passed" | "failed" | "infrastructure_error";
	pass: boolean;
	checks: GradeCheck[];
	protected_violations: string[];
	artifacts: Array<{
		path: string;
		sha256: string | null;
		bytes: number | null;
	}>;
	notes: string[];
};

export type TrialRecord = {
	schema_version: "afol_eval_trial_v1";
	run_id: string;
	trial_id: string;
	case_id: string;
	case_version: string;
	category: string;
	arm: TreatmentArm;
	repetition: number;
	control: ControlKind;
	adapter: {
		kind: AdapterKind;
		model: string | null;
		effort: string | null;
		is_deterministic_stub: boolean;
		live_model: boolean;
	};
	prompt_sha256: string;
	fixture_sha256: string;
	afol_runtime_sha256: string | null;
	treatment_sha256: string | null;
	control_sha256: string | null;
	status: TrialStatus;
	failure_class: "none" | "agent" | "infrastructure" | "control";
	timing: {
		setup_ms: number;
		execution_wall_ms: number | null;
		grading_wall_ms: number | null;
		total_wall_ms: number;
	};
	resources: {
		cpu_seconds: number | null;
		max_rss_bytes: number | null;
		disk_bytes_before: number;
		disk_bytes_after: number;
		disk_bytes_delta: number;
		output_bytes: number;
		reported_cost_usd: number | null;
	};
	metrics: unknown;
	grading: GradeResult | null;
	protected_violations: string[];
	notes: string[];
	raw_evidence: {
		events_path: string | null;
		events_sha256: string | null;
		adapter_stdout_sha256: string | null;
		adapter_stderr_sha256: string | null;
	};
};

export type RunSummary = {
	schema_version: "afol_eval_run_v1";
	run_id: string;
	created_at: string;
	manifest_id: string;
	harness_revision: string | null;
	harness_dirty: boolean | null;
	opencode_version: string | null;
	profile: string;
	adapter: AdapterKind;
	control: ControlKind;
	treatment_order_seed: string | null;
	live_model_comparison: boolean;
	live_model_reason: string;
	total_trials: number;
	passed: number;
	failed: number;
	infrastructure_errors: number;
	cap_exceeded: number;
	timeouts: number;
	per_arm: Record<
		TreatmentArm,
		{
			trials: number;
			passed: number;
			pass_rate: number | null;
			tokens_total: number | null;
			wall_ms_total: number;
		}
	>;
	notes: string[];
};
