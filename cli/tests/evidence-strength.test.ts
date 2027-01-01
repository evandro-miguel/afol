import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	classifyEvidenceStrength,
	type EvidenceStrength,
	evidenceStrengthWarning,
} from "../services/workbench/verify";

type CorpusCase = {
	id: string;
	commands: string[];
	expected_classification: EvidenceStrength;
	expected_warning: boolean;
};

type Corpus = {
	weak_cases: CorpusCase[];
	good_cases: CorpusCase[];
};

const corpus = JSON.parse(
	readFileSync(
		new URL("./fixtures/done-evidence-strength-corpus.json", import.meta.url),
		"utf8",
	),
) as Corpus;

const repoRoot = join(import.meta.dir, "..", "..");
const cliPath = join(repoRoot, "cli", "main.ts");

function mkRoot(name: string): string {
	return mkdtempSync(join(tmpdir(), `evidence-strength-${name}-`));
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

function parseEnvelope(stdout: string): {
	data?: {
		status?: string;
		warnings?: string[];
	};
} {
	return JSON.parse(stdout) as {
		data?: { status?: string; warnings?: string[] };
	};
}

function setupTask(root: string): { session: string; evidencePath: string } {
	writeCliProjectContract(root);
	const created = runKernel(root, [
		"new",
		"weak-evidence",
		"--no-spec-required",
		"--reason",
		"fixture",
		"--json",
	]);
	expect(created.status).toBe(0);
	const session = readFileSync(
		join(root, ".afol", "wb", ".active_session"),
		"utf8",
	).trim();
	const started = runKernel(root, ["st", "T-01", "--json"]);
	expect(started.status).toBe(0);
	return {
		session,
		evidencePath: join(root, ".afol", "wb", session, ".evidence.jsonl"),
	};
}

function readEvidence(evidencePath: string): Array<Record<string, unknown>> {
	return readFileSync(evidencePath, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function warningText(entry: Record<string, unknown> | undefined): string {
	return ((entry?.warnings ?? []) as string[]).join("\n");
}

describe("evidence strength corpus", () => {
	test("weak and good cases keep frozen classifications", () => {
		expect(corpus.weak_cases.length).toBeGreaterThanOrEqual(12);
		expect(corpus.good_cases.length).toBeGreaterThanOrEqual(40);
		for (const entry of [...corpus.weak_cases, ...corpus.good_cases]) {
			const classification = classifyEvidenceStrength(entry.commands);
			expect({ id: entry.id, classification }).toEqual({
				id: entry.id,
				classification: entry.expected_classification,
			});
			expect({
				id: entry.id,
				warns: evidenceStrengthWarning(entry.commands) !== null,
			}).toEqual({ id: entry.id, warns: entry.expected_warning });
		}
	});

	test("warning is one line, bounded, and names the command", () => {
		const warning = evidenceStrengthWarning(["python3 --version"]);
		expect(warning).toContain("python3 --version");
		expect(warning).toContain("task-specific");
		expect(warning).not.toContain("\n");
		expect(Buffer.byteLength(warning ?? "", "utf8")).toBeLessThanOrEqual(200);
		const longWarning = evidenceStrengthWarning([
			`python3 --version ${"x".repeat(500)}`,
		]);
		expect(Buffer.byteLength(longWarning ?? "", "utf8")).toBeLessThanOrEqual(
			200,
		);
	});
});

describe("done weak-evidence advisory warnings", () => {
	test("environment probe exits zero, closes, and warns in output and evidence", () => {
		const root = mkRoot("probe");
		try {
			const { evidencePath } = setupTask(root);
			const proc = runKernel(root, [
				"d",
				"T-01",
				"-x",
				"python3 --version",
				"--json",
			]);
			expect(proc.status).toBe(0);
			const payload = parseEnvelope(proc.stdout as string);
			expect(payload.data?.status).toBe("committed_with_warnings");
			expect(payload.data?.warnings?.join("\n")).toContain("environment-only");
			expect(payload.data?.warnings?.join("\n")).toContain("python3 --version");
			const evidence = readEvidence(evidencePath);
			expect(evidence).toHaveLength(1);
			expect(warningText(evidence[0])).toContain("environment-only");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("existence-only check exits zero, closes, and warns in text output", () => {
		const root = mkRoot("exists");
		try {
			writeFileSync(join(root, "receipt.md"), "synthetic receipt\n");
			const { evidencePath } = setupTask(root);
			const proc = runKernel(root, ["d", "T-01", "-x", "test -s receipt.md"]);
			expect(proc.status).toBe(0);
			expect(proc.stdout).toContain("warning:");
			expect(proc.stdout).toContain("only checks existence");
			expect(proc.stdout).toContain("test -s receipt.md");
			const evidence = readEvidence(evidencePath);
			expect(warningText(evidence[0])).toContain("only checks existence");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("unclassified command exits zero without warning", () => {
		const root = mkRoot("good");
		try {
			const { evidencePath } = setupTask(root);
			const proc = runKernel(root, [
				"d",
				"T-01",
				"-x",
				"bun -e 'console.log(1 | 2)'",
				"--json",
			]);
			expect(proc.status).toBe(0);
			const payload = parseEnvelope(proc.stdout as string);
			expect(payload.data?.status).toBe("done");
			expect(payload.data?.warnings).toEqual([]);
			const evidence = readEvidence(evidencePath);
			expect(evidence[0]?.warnings).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("repeated weak argv steps warn once and keep success authorization", () => {
		const root = mkRoot("repeated");
		try {
			const { evidencePath } = setupTask(root);
			const proc = runKernel(root, [
				"d",
				"T-01",
				"-x",
				"python3 --version",
				"-x",
				"node --version",
				"--json",
			]);
			expect(proc.status).toBe(0);
			const payload = parseEnvelope(proc.stdout as string);
			expect(payload.data?.warnings).toHaveLength(1);
			expect(payload.data?.warnings?.[0]).toContain("environment-only");
			const entries = readEvidence(evidencePath);
			expect(entries).toHaveLength(2);
			expect(entries[0]?.warnings).toBeUndefined();
			expect(warningText(entries[1])).toContain("environment-only");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("batch shared existence check warns without changing completion", () => {
		const root = mkRoot("batch");
		try {
			writeFileSync(join(root, "receipt.md"), "synthetic receipt\n");
			writeCliProjectContract(root);
			const created = runKernel(root, [
				"new",
				"weak-evidence",
				"--task",
				"first",
				"--task",
				"second",
				"--no-spec-required",
				"--reason",
				"fixture",
				"--json",
			]);
			expect(created.status).toBe(0);
			const session = readFileSync(
				join(root, ".afol", "wb", ".active_session"),
				"utf8",
			).trim();
			for (const taskId of ["T-01", "T-02"]) {
				expect(runKernel(root, ["st", taskId, "--json"]).status).toBe(0);
			}
			const proc = runKernel(root, [
				"d",
				"T-01..T-02",
				"-x",
				"test -s receipt.md",
				"--json",
			]);
			expect(proc.status).toBe(0);
			const payload = parseEnvelope(proc.stdout as string);
			expect(payload.data?.warnings).toHaveLength(1);
			expect(payload.data?.warnings?.[0]).toContain("only checks existence");
			const evidencePath = join(
				root,
				".afol",
				"wb",
				session,
				".evidence.jsonl",
			);
			expect(existsSync(evidencePath)).toBe(true);
			const entries = readEvidence(evidencePath);
			expect(entries).toHaveLength(2);
			for (const entry of entries) {
				expect(warningText(entry)).toContain("only checks existence");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
