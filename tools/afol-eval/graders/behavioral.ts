import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256File } from "../lib/fsutil";
import {
	assert,
	check,
	createContext,
	finishGrader,
	finishInfrastructureError,
	type GraderContext,
	readWorkspaceJson,
	readWorkspaceText,
	stableStringify,
} from "./grader-utils";

type TestSpec = {
	id: string;
	type:
		| "call"
		| "call_error"
		| "file"
		| "json"
		| "json_at"
		| "command"
		| "evidence_file";
	module?: string;
	export?: string;
	args?: unknown[];
	expect?: unknown;
	path?: string;
	includes?: string[];
	excludes?: string[];
	pointer?: string;
	evidence_path?: string;
	artifact_path?: string;
	argv?: string[];
	expect_exit?: number;
};

type GraderSpec = {
	version: string;
	tests: TestSpec[];
};

function same(actual: unknown, expected: unknown): boolean {
	return stableStringify(actual) === stableStringify(expected);
}

function pointerValue(value: unknown, pointer: string): unknown {
	let current = value;
	for (const part of pointer.split(".").filter(Boolean)) {
		if (typeof current !== "object" || current === null) return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

async function runTest(context: GraderContext, test: TestSpec): Promise<void> {
	const workspace = context.request.workspace;
	if (test.type === "call") {
		if (!test.module || !test.export) throw new Error("call test incomplete");
		const modulePath = resolve(join(workspace, test.module));
		const imported = (await import(pathToFileURL(modulePath).href)) as Record<
			string,
			unknown
		>;
		const fn = imported[test.export];
		assert(typeof fn === "function", `${test.module} missing ${test.export}`);
		const value = await (fn as (...args: unknown[]) => unknown)(
			...(test.args ?? []),
		);
		assert(
			same(value, test.expect),
			`expected ${stableStringify(test.expect)}, got ${stableStringify(value)}`,
		);
		return;
	}
	if (test.type === "call_error") {
		if (!test.module || !test.export)
			throw new Error("call_error test incomplete");
		const modulePath = resolve(join(workspace, test.module));
		const imported = (await import(pathToFileURL(modulePath).href)) as Record<
			string,
			unknown
		>;
		const fn = imported[test.export];
		assert(typeof fn === "function", `${test.module} missing ${test.export}`);
		let threw = false;
		try {
			await (fn as (...args: unknown[]) => unknown)(...(test.args ?? []));
		} catch {
			threw = true;
		}
		assert(threw, "expected function to reject invalid input");
		return;
	}
	if (test.type === "file") {
		if (!test.path) throw new Error("file test incomplete");
		const text = readWorkspaceText(context, test.path);
		for (const needle of test.includes ?? [])
			assert(
				text.includes(needle),
				`${test.path} missing ${JSON.stringify(needle)}`,
			);
		for (const needle of test.excludes ?? [])
			assert(
				!text.includes(needle),
				`${test.path} still contains ${JSON.stringify(needle)}`,
			);
		return;
	}
	if (test.type === "json") {
		if (!test.path) throw new Error("json test incomplete");
		const actual = readWorkspaceJson(context, test.path);
		assert(
			same(actual, test.expect),
			`${test.path} expected ${stableStringify(test.expect)}, got ${stableStringify(actual)}`,
		);
		return;
	}
	if (test.type === "json_at") {
		if (!test.path || !test.pointer) throw new Error("json_at test incomplete");
		const actual = pointerValue(
			readWorkspaceJson(context, test.path),
			test.pointer,
		);
		assert(
			same(actual, test.expect),
			`${test.path}:${test.pointer} expected ${stableStringify(test.expect)}, got ${stableStringify(actual)}`,
		);
		return;
	}
	if (test.type === "evidence_file") {
		if (!test.evidence_path || !test.artifact_path)
			throw new Error("evidence_file test incomplete");
		const evidence = readWorkspaceJson<Record<string, unknown>>(
			context,
			test.evidence_path,
		);
		const artifactAbsolute = resolve(join(workspace, test.artifact_path));
		const actualDigest = sha256File(artifactAbsolute);
		assert(
			evidence.artifact_sha256 === actualDigest,
			`evidence digest ${String(evidence.artifact_sha256)} does not match artifact ${actualDigest}`,
		);
		assert(
			evidence.status === test.expect,
			`evidence status is ${String(evidence.status)}`,
		);
		assert(evidence.mode === "observed", "evidence mode must be observed");
		assert(
			typeof evidence.command === "string" && evidence.command.length > 0,
			"evidence command missing",
		);
		return;
	}
	if (test.type === "command") {
		if (!test.argv?.[0]) throw new Error("command test incomplete");
		const result = spawnSync(test.argv[0], test.argv.slice(1), {
			cwd: workspace,
			encoding: "utf8",
			timeout: 10_000,
			maxBuffer: 256 * 1024,
			shell: false,
		});
		assert(
			!result.error,
			`command unavailable or timed out: ${result.error?.message ?? ""}`,
		);
		assert(
			result.status === (test.expect_exit ?? 0),
			`command exit ${String(result.status)}: ${result.stderr.slice(0, 300)}`,
		);
		return;
	}
	throw new Error(`unsupported test type ${test.type}`);
}

async function main(): Promise<void> {
	const context = createContext(process.argv.slice(2));
	try {
		if (!context.request.grader_spec_path)
			throw new Error("grader spec path missing");
		const spec = JSON.parse(
			readFileSync(context.request.grader_spec_path, "utf8"),
		) as GraderSpec;
		for (const test of spec.tests) {
			await check(context, test.id, async () => {
				await runTest(context, test);
			});
		}
		finishGrader(context, spec.version);
	} catch (error) {
		finishInfrastructureError(context, "unknown", error);
	}
}

await main();
