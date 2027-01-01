import type {
	AdapterKind,
	ControlKind,
	EvalCase,
	ProcessObservation,
	TreatmentArm,
} from "../lib/types";

export type AdapterRequest = {
	caseDef: EvalCase;
	workspace: string;
	trialDir: string;
	arm: TreatmentArm;
	control: ControlKind;
	timeoutSeconds: number;
	maxOutputBytes: number;
	model: string | null;
	effort: string | null;
};

export type AdapterResponse = {
	process: ProcessObservation;
	events: string[];
	notes: string[];
	reported_cost_usd?: number | null;
};

export type Adapter = {
	kind: AdapterKind;
	liveModel: boolean;
	execute(request: AdapterRequest): Promise<AdapterResponse>;
};
