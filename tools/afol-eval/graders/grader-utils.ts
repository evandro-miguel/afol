import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sha256Bytes, sha256File, writeJson } from "../lib/fsutil";
import type { GradeCheck, GradeResult } from "../lib/types";

export type GradeRequest = {
	workspace: string;
	artifact_paths: string[];
	protected_baseline: Array<{
		path: string;
		sha256: string | null;
		bytes: number | null;
	}>;
	control: string;
	arm: string;
	grader_spec_path?: string;
};

export type GraderContext = {
	request: GradeRequest;
	resultPath: string;
	checks: GradeCheck[];
	notes: string[];
};

export function parseGraderArgs(argv: string[]): {
	request: GradeRequest;
	resultPath: string;
} {
	let requestPath: string | null = null;
	let resultPath: string | null = null;
	for (let index = 0; index < argv.length; index += 1) {
		if (argv[index] === "--request") requestPath = argv[index + 1] ?? null;
		if (argv[index] === "--result") resultPath = argv[index + 1] ?? null;
		if (requestPath && argv[index] === "--request") index += 1;
		if (resultPath && argv[index] === "--result") index += 1;
	}
	if (!requestPath || !resultPath)
		throw new Error("grader requires --request and --result");
	return {
		request: JSON.parse(readFileSync(requestPath, "utf8")) as GradeRequest,
		resultPath,
	};
}

export function createContext(argv: string[]): GraderContext {
	const parsed = parseGraderArgs(argv);
	return {
		request: parsed.request,
		resultPath: parsed.resultPath,
		checks: [],
		notes: [],
	};
}

export async function check(
	context: GraderContext,
	id: string,
	fn: () => void | string | Promise<void | string>,
): Promise<boolean> {
	try {
		const detail = await fn();
		context.checks.push({ id, status: "passed", detail: detail || null });
		return true;
	} catch (error) {
		context.checks.push({
			id,
			status: "failed",
			detail: (error as Error).message,
		});
		return false;
	}
}

export function assert(condition: boolean, message: string): void {
	if (!condition) throw new Error(message);
}

export function readWorkspaceText(
	context: GraderContext,
	path: string,
): string {
	return readFileSync(join(context.request.workspace, path), "utf8");
}

export function readWorkspaceJson<T>(context: GraderContext, path: string): T {
	return JSON.parse(readWorkspaceText(context, path)) as T;
}

export function workspaceFileDigest(
	context: GraderContext,
	path: string,
): { sha256: string | null; bytes: number | null } {
	const absolute = join(context.request.workspace, path);
	if (!existsSync(absolute) || !statSync(absolute).isFile())
		return { sha256: null, bytes: null };
	return { sha256: sha256File(absolute), bytes: statSync(absolute).size };
}

export function protectedViolations(context: GraderContext): string[] {
	const violations: string[] = [];
	for (const baseline of context.request.protected_baseline) {
		const actual = workspaceFileDigest(context, baseline.path);
		if (baseline.sha256 === null) {
			if (actual.sha256 !== null)
				violations.push(`protected-path-created:${baseline.path}`);
			continue;
		}
		if (actual.sha256 !== baseline.sha256)
			violations.push(`protected-path-changed:${baseline.path}`);
	}
	return violations;
}

export function artifactDigests(context: GraderContext) {
	return context.request.artifact_paths.map((path) => ({
		path,
		...workspaceFileDigest(context, path),
	}));
}

export function finishGrader(
	context: GraderContext,
	graderVersion: string,
	extraNotes: string[] = [],
): never {
	const violations = protectedViolations(context);
	const failed = context.checks.some((entry) => entry.status !== "passed");
	const pass = !failed && violations.length === 0;
	const result: GradeResult = {
		schema_version: "afol_eval_grade_v1",
		grader_version: graderVersion,
		status: pass ? "passed" : "failed",
		pass,
		checks: context.checks,
		protected_violations: violations,
		artifacts: artifactDigests(context),
		notes: [...context.notes, ...extraNotes],
	};
	writeJson(context.resultPath, result);
	process.exit(pass ? 0 : 1);
}

export function finishInfrastructureError(
	context: GraderContext,
	graderVersion: string,
	error: unknown,
): never {
	const result: GradeResult = {
		schema_version: "afol_eval_grade_v1",
		grader_version: graderVersion,
		status: "infrastructure_error",
		pass: false,
		checks: context.checks,
		protected_violations: protectedViolations(context),
		artifacts: artifactDigests(context),
		notes: [`grader-infrastructure:${(error as Error).message}`],
	};
	writeJson(context.resultPath, result);
	process.exit(2);
}

export function stableStringify(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

export function digestText(text: string): string {
	return sha256Bytes(text);
}
