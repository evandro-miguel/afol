import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	AFOL_EVAL_BASE_REVISION,
	CATALOG_CASES,
	PROFILE_DEFINITIONS,
} from "../catalog";
import { fileLock, lockDirectory, sha256Bytes } from "./fsutil";
import type {
	DirectoryLock,
	EvalCase,
	EvalManifest,
	EvalProfile,
} from "./types";

export const EVAL_ROOT = resolve(import.meta.dir, "..");
export const MANIFEST_PATH = join(EVAL_ROOT, "manifest.lock.json");

function optionalDirectory(
	root: string,
	displayPath: string,
): DirectoryLock | undefined {
	return existsSync(root) ? lockDirectory(root, displayPath) : undefined;
}

export function buildManifest(): EvalManifest {
	const cases: EvalCase[] = CATALOG_CASES.map((entry) => {
		const root = join(EVAL_ROOT, entry.fixtureDir);
		const rel = (suffix: string) => `${entry.fixtureDir}/${suffix}`;
		const fixture = lockDirectory(join(root, "fixture"), rel("fixture"));
		const vanilla = optionalDirectory(
			join(root, "treatments", "vanilla"),
			rel("treatments/vanilla"),
		);
		const afol = optionalDirectory(
			join(root, "treatments", "afol"),
			rel("treatments/afol"),
		);
		const positive = optionalDirectory(
			join(root, "controls", "positive"),
			rel("controls/positive"),
		);
		const negative = optionalDirectory(
			join(root, "controls", "negative"),
			rel("controls/negative"),
		);
		if (!positive || !negative)
			throw new Error(
				`${entry.id}: positive and negative controls are required`,
			);
		const graderPath = join(EVAL_ROOT, entry.graderEntry);
		const grader = fileLock(graderPath, entry.graderEntry);
		const graderSpec = fileLock(
			join(EVAL_ROOT, entry.graderSpec),
			entry.graderSpec,
		);
		return {
			id: entry.id,
			version: entry.version,
			category: entry.category,
			prompt: entry.prompt,
			prompt_sha256: sha256Bytes(entry.prompt),
			fixture,
			treatments: {
				...(vanilla ? { vanilla } : {}),
				...(afol ? { afol } : {}),
			},
			controls: { positive, negative },
			protected_paths: [...entry.protectedPaths],
			artifact_paths: [...entry.artifactPaths],
			grader: {
				entry: entry.graderEntry,
				entry_sha256: grader.sha256,
				spec: entry.graderSpec,
				spec_sha256: graderSpec.sha256,
				version: entry.version,
			},
			timeout_seconds: entry.timeoutSeconds,
			max_disk_mb: entry.maxDiskMb,
			max_output_kb: entry.maxOutputKb,
			max_events: entry.maxEvents,
			max_total_tokens: entry.maxTotalTokens,
			max_tool_calls: entry.maxToolCalls,
		};
	});
	const profiles: EvalProfile[] = PROFILE_DEFINITIONS.map((profile) => ({
		id: profile.id,
		description: profile.description,
		case_ids: [...profile.caseIds],
		arms: ["vanilla", "afol"],
		repetitions: profile.repetitions,
		trial_timeout_seconds: profile.trialTimeoutSeconds,
		max_parallel: profile.maxParallel,
	}));
	return {
		schema_version: "afol_eval_manifest_v1",
		manifest_id: "afol-agent-eval-2026-12-31-v1",
		afol_source: {
			repository: "https://github.com/evandro-miguel/afol",
			base_revision: AFOL_EVAL_BASE_REVISION,
		},
		limits: {
			max_events_per_trial: 4096,
			max_parallel: 2,
			max_disk_mb_per_trial: 64,
			max_output_kb_per_trial: 256,
		},
		profiles,
		cases,
	};
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

export function loadManifest(path = MANIFEST_PATH): EvalManifest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`manifest unreadable: ${(error as Error).message}`);
	}
	const record = requireRecord(parsed, "manifest");
	if (record.schema_version !== "afol_eval_manifest_v1")
		throw new Error("manifest schema mismatch");
	if (!Array.isArray(record.cases) || !Array.isArray(record.profiles))
		throw new Error("manifest cases/profiles missing");
	return record as unknown as EvalManifest;
}

export function manifestMismatch(expected: EvalManifest): string[] {
	const actual = buildManifest();
	return sha256Bytes(JSON.stringify(actual)) ===
		sha256Bytes(JSON.stringify(expected))
		? []
		: ["manifest-stale:run bun run tools/afol-eval/update-manifest.ts"];
}

export function findCase(manifest: EvalManifest, id: string): EvalCase {
	const entry = manifest.cases.find((candidate) => candidate.id === id);
	if (!entry) throw new Error(`unknown benchmark case: ${id}`);
	return entry;
}

export function findProfile(manifest: EvalManifest, id: string): EvalProfile {
	const profile = manifest.profiles.find((candidate) => candidate.id === id);
	if (!profile) throw new Error(`unknown benchmark profile: ${id}`);
	return profile;
}
