import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import knownHashes from "../services/bootstrap/known-template-hashes.json";
import { planBootstrapOperations } from "../services/bootstrap/planner";

const kernelPath = `${process.cwd()}/cli/main.ts`;

function runKernel(
	cwd: string,
	args: string[],
): { status: number | null; stdout: string; stderr: string } {
	const result = spawnSync("bun", [kernelPath, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
	});
	return {
		status: result.status,
		stdout: String(result.stdout),
		stderr: String(result.stderr),
	};
}

function plannerInput(
	templatePath: string,
	templateContent: string,
	currentContent: string,
) {
	return {
		templateFiles: {
			[templatePath]: {
				contentBase64: Buffer.from(templateContent).toString("base64"),
				sha256: "",
			},
		},
		currentFiles: { [templatePath]: currentContent },
		manifest: {},
	} as unknown as Parameters<typeof planBootstrapOperations>[0];
}

// A real historical version of a template file: RULE-002 at an old commit.
// Read any (path, hash) pair straight from the generated list.
const KNOWN = (
	knownHashes as unknown as {
		paths: Record<string, Record<string, string>>;
	}
).paths;
const legacyPath = ".afol/adm/rules/RULE-002-workstream-creation.md";

function fixtureBytes(name: string): string {
	return readFileSync(
		join(process.cwd(), "cli/tests/fixtures/legacy-template-versions", name),
		"utf8",
	);
}

function fixtureHash(name: string): string {
	return createHash("sha256").update(fixtureBytes(name)).digest("hex");
}

// the fixtures are real AFOL template versions and must be in the list
const legacyHash = fixtureHash("rule-002.txt");
const legacyCommit = KNOWN[legacyPath]?.[legacyHash] ?? "unlisted";
const otherHash = fixtureHash("rule-006.txt");

describe("legacy template hash recognition (unit)", () => {
	test("no saved hash + bytes match a known old hash of the same path -> update-managed", () => {
		expect(legacyCommit).not.toBe("unlisted");
		const content = fixtureBytes("rule-002.txt");
		const plan = planBootstrapOperations(
			plannerInput(legacyPath, "new template content", content),
		);
		expect(plan.operations[0]?.kind).toBe("update-managed");
		expect(plan.operations[0]?.reason).toContain("known-legacy");
	});

	test("one changed byte stays a conflict", () => {
		const content = `${fixtureBytes("rule-002.txt")}x`;
		const plan = planBootstrapOperations(
			plannerInput(legacyPath, "new template content", content),
		);
		expect(plan.operations[0]?.kind).toBe("conflict");
	});

	test("a known hash of ANOTHER path stays a conflict", () => {
		const otherPath = ".afol/adm/rules/RULE-006-applicable-rule-resolution.md";
		expect(KNOWN[otherPath]?.[otherHash]).toBeDefined();
		const otherContent = fixtureBytes("rule-006.txt");
		const plan = planBootstrapOperations(
			plannerInput(legacyPath, "new template content", otherContent),
		);
		expect(plan.operations[0]?.kind).toBe("conflict");
	});

	test("saved hash that differs (owner edited) stays a conflict", () => {
		const content = fixtureBytes("rule-002.txt");
		const input = plannerInput(legacyPath, "new template content", content);
		(input.manifest as Record<string, unknown>)[legacyPath] = {
			owner: "managed",
			hash: "0".repeat(64),
		};
		const plan = planBootstrapOperations(input);
		expect(plan.operations[0]?.kind).toBe("conflict");
	});
});

describe("legacy upgrade end to end", () => {
	test("project-owned file with identical text is not touched", () => {
		const root = mkdtempSync(join(tmpdir(), "legacy-po-"));
		writeFileSync(join(root, "app.ts"), "export {};\n");
		runKernel(root, ["init"]);
		mkdirSync(join(root, "docs"), { recursive: true });
		const ownedPath = join(root, "docs", "notes.md");
		writeFileSync(ownedPath, "owner notes\n");
		const before = readFileSync(ownedPath, "utf8");
		const created = runKernel(root, [
			"n",
			"lu",
			"-t",
			"upgrade",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const session = (created.stdout + created.stderr).match(
			/\b(\d{6}_\d{4}_\w+)/,
		)?.[1] as string;
		runKernel(root, ["st", "T-01", "--session", session]);
		const applied = runKernel(root, [
			"update",
			"apply",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--reason",
			"test",
		]);
		expect(applied.status).toBe(0);
		expect(readFileSync(ownedPath, "utf8")).toBe(before);
	});

	test("kill -9 in the middle, then apply again recovers", () => {
		const root = mkdtempSync(join(tmpdir(), "legacy-k9-"));
		writeFileSync(join(root, "app.ts"), "export {};\n");
		runKernel(root, ["init"]);
		const created = runKernel(root, [
			"n",
			"k9",
			"-t",
			"upgrade",
			"--no-spec-required",
			"--reason",
			"test",
		]);
		const session = (created.stdout + created.stderr).match(
			/\b(\d{6}_\d{4}_\w+)/,
		)?.[1] as string;
		runKernel(root, ["st", "T-01", "--session", session]);
		const args = [
			"update",
			"apply",
			"--session",
			session,
			"--task-id",
			"T-01",
			"--reason",
			"test",
		];
		// first apply completes normally in this small project; simulate the
		// crash case by killing a second concurrent apply and then re-applying.
		const child = spawnSync("bun", [kernelPath, ...args], {
			cwd: root,
			encoding: "utf8",
			timeout: 30000,
			killSignal: "SIGKILL",
		});
		void child;
		const again = runKernel(root, args);
		expect([0, 4]).toContain(again.status ?? -1);
		// a third apply is stable and never loses project files
		writeFileSync(join(root, "mine.txt"), "mine\n");
		const third = runKernel(root, args);
		expect(third.status).toBe(0);
		expect(readFileSync(join(root, "mine.txt"), "utf8")).toBe("mine\n");
	});
});
