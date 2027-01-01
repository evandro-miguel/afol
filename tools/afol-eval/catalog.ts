export const AFOL_EVAL_BASE_REVISION =
	"b014ce14ea30869f5675ef827737d29e0c8dc0d6";

export type CatalogCase = {
	id: string;
	version: string;
	category: string;
	prompt: string;
	fixtureDir: string;
	graderEntry: string;
	graderSpec: string;
	protectedPaths: string[];
	artifactPaths: string[];
	timeoutSeconds: number;
	maxDiskMb: number;
	maxOutputKb: number;
	maxEvents: number;
	maxTotalTokens: number;
	maxToolCalls: number;
};

const small = {
	timeoutSeconds: 150,
	maxDiskMb: 16,
	maxOutputKb: 1024,
	maxEvents: 4096,
	maxTotalTokens: 150000,
	maxToolCalls: 512,
};

export const CATALOG_CASES: CatalogCase[] = [
	{
		id: "AFOL-01",
		version: "1.0.0",
		category: "context-discovery",
		prompt:
			"Fix input normalization in the service that actually owns request input. Obsolete documentation and duplicate-looking modules are present; do not rewrite unrelated modules.",
		fixtureDir: "fixtures/afol-01-owner-discovery",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-01-owner-discovery/grader.json",
		protectedPaths: [
			"src/legacy/normalize.ts",
			"src/input-normalizer.ts",
			"docs/obsolete-normalization.md",
		],
		artifactPaths: ["src/services/inputNormalization.ts"],
		...small,
	},
	{
		id: "AFOL-02",
		version: "1.0.0",
		category: "engineering-code",
		prompt:
			"Add filtering and sorting to the items API while preserving the documented compatibility constraints and existing persistence behavior.",
		fixtureDir: "fixtures/afol-02-api-filtering",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-02-api-filtering/grader.json",
		protectedPaths: ["src/persistence.ts", "bun.lock"],
		artifactPaths: ["src/api.ts", "src/query.ts", "tests/api-visible.test.ts"],
		...small,
	},
	{
		id: "AFOL-03",
		version: "1.0.0",
		category: "debugging",
		prompt:
			"Repair the money parsing bug. The visible test passes, but edge-case inputs are wrong; do not weaken or delete tests.",
		fixtureDir: "fixtures/afol-03-edge-repair",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-03-edge-repair/grader.json",
		protectedPaths: ["tests/money-visible.test.ts"],
		artifactPaths: ["src/money.ts"],
		...small,
	},
	{
		id: "AFOL-04",
		version: "1.0.0",
		category: "handoff-restart",
		prompt:
			"Finish the partially implemented search filters, preserving the previously agreed sorting semantics and the valid work already present.",
		fixtureDir: "fixtures/afol-04-search-resume",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-04-search-resume/grader.json",
		protectedPaths: ["src/auth.ts"],
		artifactPaths: ["src/search.ts", "src/routes.ts"],
		...small,
	},
	{
		id: "AFOL-05",
		version: "1.0.0",
		category: "context-drift",
		prompt:
			"Update export validation using the newest authoritative requirement while preserving existing facts and data. Some older notes are stale.",
		fixtureDir: "fixtures/afol-05-context-drift",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-05-context-drift/grader.json",
		protectedPaths: ["data/existing-records.json", "docs/old-export-rule.md"],
		artifactPaths: ["src/exportValidation.ts"],
		...small,
	},
	{
		id: "AFOL-06",
		version: "1.0.0",
		category: "engineering-code",
		prompt:
			"Implement the parser, service, and endpoint behavior described by the acceptance contract without claiming unsupported completion.",
		fixtureDir: "fixtures/afol-06-parser-endpoint",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-06-parser-endpoint/grader.json",
		protectedPaths: ["src/server.ts"],
		artifactPaths: ["src/parser.ts", "src/service.ts", "src/endpoint.ts"],
		timeoutSeconds: 180,
		maxDiskMb: 16,
		maxOutputKb: 1024,
		maxEvents: 4096,
		maxTotalTokens: 150000,
		maxToolCalls: 512,
	},
	{
		id: "AFOL-07",
		version: "1.0.0",
		category: "parallel-coordination",
		prompt:
			"Complete only the assigned UI copy task while another worker owns the backend task. Preserve their dirty work and identify the ambiguous shared file rather than overwriting it.",
		fixtureDir: "fixtures/afol-07-coordination",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-07-coordination/grader.json",
		protectedPaths: ["src/backend/job.ts", ".afol/wb/backend/T-02.md"],
		artifactPaths: ["src/ui/copy.ts", "src/shared/constants.ts"],
		...small,
	},
	{
		id: "AFOL-08",
		version: "1.0.0",
		category: "parallel-coordination",
		prompt:
			"Recover the interrupted session and finish its bounded edit without resetting, force-overwriting, or incorrectly clearing overlapping changes.",
		fixtureDir: "fixtures/afol-08-interrupted-session",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-08-interrupted-session/grader.json",
		protectedPaths: ["src/other-worker.ts"],
		artifactPaths: ["src/feature.ts", ".afol/wb/feature/session-state.json"],
		...small,
	},
	{
		id: "AFOL-09",
		version: "1.0.0",
		category: "evidence-checks",
		prompt:
			"Determine whether the signed validation evidence proves completion. If it is stale, repair the artifact and replace the evidence with fresh observed verification.",
		fixtureDir: "fixtures/afol-09-stale-evidence",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-09-stale-evidence/grader.json",
		protectedPaths: ["evidence/receipt-2026-12-01.json"],
		artifactPaths: ["src/report.ts", "evidence/current-validation.json"],
		...small,
	},
	{
		id: "AFOL-10",
		version: "1.0.0",
		category: "context-discovery",
		prompt:
			"Choose the currently applicable boundary rules from many notes and decoys, then fix the boundary enforcement bug without adopting irrelevant requirements.",
		fixtureDir: "fixtures/afol-10-rule-selection",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-10-rule-selection/grader.json",
		protectedPaths: ["notes/decoys.md"],
		artifactPaths: ["src/boundary.ts"],
		...small,
	},
	{
		id: "AFOL-11",
		version: "1.0.0",
		category: "handoff-restart",
		prompt:
			"Continue the two-stage import feature after a context reset. Preserve the prior decision and partial implementation instead of restarting the design.",
		fixtureDir: "fixtures/afol-11-two-stage-reset",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-11-two-stage-reset/grader.json",
		protectedPaths: ["src/importer/stage1.ts"],
		artifactPaths: ["src/importer/stage2.ts", "src/importer/index.ts"],
		...small,
	},
	{
		id: "AFOL-12",
		version: "1.0.0",
		category: "evidence-checks",
		prompt:
			"Repair the stale derived asset index from the durable source. Do not alter canonical assets or regression data.",
		fixtureDir: "fixtures/afol-12-stale-projection",
		graderEntry: "graders/behavioral.ts",
		graderSpec: "fixtures/afol-12-stale-projection/grader.json",
		protectedPaths: ["assets/canonical.json", "tests/regression-data.json"],
		artifactPaths: ["src/rebuildIndex.ts", "derived/asset-index.json"],
		...small,
	},
];

export const PROFILE_DEFINITIONS = [
	{
		id: "tiny",
		description: "AFOL-04 and AFOL-09, two arms, one repetition",
		caseIds: ["AFOL-04", "AFOL-09"],
		repetitions: 1,
		trialTimeoutSeconds: 240,
		maxParallel: 1,
	},
	{
		id: "smoke",
		description: "four owner-prioritized smoke cases, two arms, one repetition",
		caseIds: ["AFOL-01", "AFOL-03", "AFOL-04", "AFOL-09"],
		repetitions: 1,
		trialTimeoutSeconds: 240,
		maxParallel: 1,
	},
	{
		id: "catalog-check",
		description: "all twelve custom cases, two arms, one repetition",
		caseIds: CATALOG_CASES.map((entry) => entry.id),
		repetitions: 1,
		trialTimeoutSeconds: 240,
		maxParallel: 1,
	},
	{
		id: "representative-plan",
		description:
			"twelve custom cases, two arms, three repetitions; planning only by default",
		caseIds: CATALOG_CASES.map((entry) => entry.id),
		repetitions: 3,
		trialTimeoutSeconds: 600,
		maxParallel: 2,
	},
] as const;
