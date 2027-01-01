import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitCommandLine } from "../core/command-line";
import { formatHelpText } from "../help";

const repoRoot = join(import.meta.dir, "..", "..");
const cliPath = join(repoRoot, "cli", "main.ts");

type HelpQuestion = {
	command: string;
	question: string;
	scope: "in_scope" | "out_of_scope" | "unknown";
	required_all: string[];
};

type HelpQuestionFixture = {
	noun_hint_expectations: Record<string, { must_contain: string[] }>;
	entries: HelpQuestion[];
};

const fixture = JSON.parse(
	readFileSyncText(new URL("./fixtures/help-questions.json", import.meta.url)),
) as HelpQuestionFixture;

function readFileSyncText(url: URL): string {
	return readFileSync(url, "utf8");
}

function runKernel(cwd: string, args: string[]): ReturnType<typeof spawnSync> {
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key === "CI" || key.startsWith("AFOL_") || key.startsWith("GIT_")) {
			delete env[key];
		}
	}
	return spawnSync(process.execPath, [cliPath, ...args], {
		cwd,
		encoding: "utf8",
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function writeCliProjectContract(root: string): void {
	mkdirSync(join(root, ".agents"), { recursive: true });
	writeFileSync(
		join(root, ".agents", "config.json"),
		JSON.stringify({
			schema_version: 1,
			paths: {
				agents_dir: ".agents",
				mutable_dir: ".afol",
				wb_dir: ".afol/wb",
				active_session_file: ".afol/wb/.active_session",
				data_dir: ".afol/data",
				data_index_dir: ".afol/data/index",
				events_file: ".afol/data/events/events.jsonl",
			},
		}),
	);
	writeFileSync(
		join(root, ".agents", "lock.json"),
		JSON.stringify({ schema_version: 1, locked: true }),
	);
}

function writeGovernanceCatalog(root: string): void {
	mkdirSync(join(root, ".afol", "adm", "roadmap"), { recursive: true });
	mkdirSync(join(root, ".afol", "adm", "specs"), { recursive: true });
	writeFileSync(
		join(root, ".afol", "adm", "roadmap", "GENERAL-ROADMAP.md"),
		"# Roadmap\n\n### F-01 Help\n\n- Status: active\n- Governing spec: .afol/adm/specs/help-spec.md\n",
	);
	writeFileSync(
		join(root, ".afol", "adm", "specs", "help-spec.md"),
		"---\ndoc_type: spec\nid: help-spec\nstatus: active\nroadmap_feature: F-01\n---\n\n# Spec\n",
	);
}

function fillPlaceholders(command: string): string {
	return command
		.replaceAll("<theme>", "root-help")
		.replaceAll("<F-id>", "F-01")
		.replaceAll("<spec-id>", "help-spec")
		.replaceAll("<task>", "task")
		.replaceAll("<reason>", "waiver")
		.replaceAll("<shell-check>", "test -d .afol && test -d .agents")
		.replaceAll("<check>", "test -d .afol")
		.replaceAll("<command>", "new");
}

describe("root help fast path", () => {
	test("answers at least ninety percent of frozen in-scope questions", () => {
		const help = formatHelpText();
		const inScope = fixture.entries.filter(
			(entry) => entry.scope === "in_scope",
		);
		const unsolved = inScope.filter(
			(entry) =>
				!entry.required_all.every((required) => help.includes(required)),
		);
		const solved = inScope.length - unsolved.length;
		expect({
			solved,
			total: inScope.length,
			ratio: solved / inScope.length,
			unsolved: unsolved.map((entry) => entry.command),
		}).toEqual({
			solved: expect.any(Number),
			total: inScope.length,
			ratio: expect.any(Number),
			unsolved: [],
		});
		expect(solved / inScope.length).toBeGreaterThanOrEqual(0.9);
	});

	test("stays within the root-help byte cap", () => {
		expect(
			Buffer.byteLength(`${formatHelpText()}\n`, "utf8"),
		).toBeLessThanOrEqual(1400);
	});

	test("printed command lines run in order once placeholders are filled", () => {
		const root = mkdtempSync(join(tmpdir(), "root-help-fast-path-"));
		try {
			writeCliProjectContract(root);
			writeGovernanceCatalog(root);
			const printed = [...formatHelpText().matchAll(/^ {2}(afol .+)$/gm)].map(
				(match) => match[1] ?? "",
			);
			expect(printed.length).toBeGreaterThanOrEqual(7);
			for (const line of printed) {
				const tokens = splitCommandLine(fillPlaceholders(line));
				expect(tokens[0]).toBe("afol");
				const proc = runKernel(root, tokens.slice(1));
				expect({
					line,
					status: proc.status,
					stdout: proc.stdout,
					stderr: proc.stderr,
				}).toEqual({ line, status: 0, stdout: expect.any(String), stderr: "" });
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("noun guesses name the right command consistently", () => {
		const root = mkdtempSync(join(tmpdir(), "root-help-nouns-"));
		try {
			writeCliProjectContract(root);
			for (const [noun, expectation] of Object.entries(
				fixture.noun_hint_expectations,
			)) {
				const outputs = [
					runKernel(root, [noun]),
					runKernel(root, [noun, "--help"]),
					runKernel(root, ["help", noun]),
				].map((proc) => {
					expect(proc.status).toBe(2);
					return `${proc.stderr}${proc.stdout}`.trim().split("\n")[0] ?? "";
				});
				expect(new Set(outputs).size).toBe(1);
				for (const required of expectation.must_contain) {
					expect(outputs[0]).toContain(required);
				}
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
