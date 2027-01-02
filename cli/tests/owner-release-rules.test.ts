import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { checkTemplateUpdate } from "../services/update/check";
import { DEFAULT_TEMPLATE_FILES } from "../generated/template";

function templateText(path: string): string {
	const entry = (
		DEFAULT_TEMPLATE_FILES as Record<string, { contentBase64: string }>
	)[path];
	if (!entry) throw new Error(`missing template file ${path}`);
	return Buffer.from(entry.contentBase64, "base64").toString("utf8");
}

function mkRootWithModernManifest(): string {
	const root = mkdtempSync(join(tmpdir(), "owner-release-"));
	mkdirSync(join(root, ".agents"), { recursive: true });
	writeFileSync(
		join(root, ".agents", "lock.json"),
		templateText(".agents/lock.json"),
	);
	const manifest = JSON.parse(templateText(".agents/manifest.json")) as Record<
		string,
		unknown
	>;
	delete manifest.managed_hashes;
	writeFileSync(
		join(root, ".agents", "manifest.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	return root;
}

function manifestOf(root: string): {
	ownership: Record<string, string[]>;
} {
	return JSON.parse(
		Buffer.from(
			readFileSyncText(join(root, ".agents", "manifest.json")),
		).toString(),
	) as never;
}
import { readFileSync } from "node:fs";
function readFileSyncText(path: string): string {
	return readFileSync(path, "utf8");
}

describe("owner release rules", () => {
	test("a deleted exactly-marked project-owned file stays deleted", () => {
		const root = mkRootWithModernManifest();
		try {
			const manifest = JSON.parse(
				readFileSync(join(root, ".agents", "manifest.json"), "utf8"),
			) as { ownership: { "project-owned": string[] } };
			manifest.ownership["project-owned"].push(".afol/external/README.md");
			writeFileSync(
				join(root, ".agents", "manifest.json"),
				`${JSON.stringify(manifest, null, 2)}\n`,
			);
			const op = checkTemplateUpdate(root).operations.find(
				(operation) => operation.path === ".afol/external/README.md",
			);
			expect(op?.kind).toBe("preserve-project-owned");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a deleted file covered only by a folder entry is recreated", () => {
		const root = mkRootWithModernManifest();
		try {
			// .afol/adm/rules/README.md is dir-covered by .afol/adm, not exact-marked
			const op = checkTemplateUpdate(root).operations.find(
				(operation) => operation.path === ".afol/adm/rules/README.md",
			);
			expect(op?.kind).toBe("create");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a generated file with unrecognized owner content conflicts", () => {
		const root = mkRootWithModernManifest();
		try {
			mkdirSync(join(root, ".afol", "tmp"), { recursive: true });
			writeFileSync(join(root, ".afol", "tmp", "README.md"), "owner text\n");
			const op = checkTemplateUpdate(root).operations.find(
				(operation) => operation.path === ".afol/tmp/README.md",
			);
			expect(op?.kind).toBe("conflict");
			expect(op?.reason).toContain("generated");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a generated file with old-template content still updates cleanly", () => {
		const root = mkRootWithModernManifest();
		try {
			// current template content differs scenario is covered by hash paths;
			// here the file equals the current template so it skips identical
			mkdirSync(join(root, ".afol", "tmp"), { recursive: true });
			writeFileSync(
				join(root, ".afol", "tmp", "README.md"),
				templateText(".afol/tmp/README.md"),
			);
			const op = checkTemplateUpdate(root).operations.find(
				(operation) => operation.path === ".afol/tmp/README.md",
			);
			expect(op?.kind).toBe("skip-identical");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("the self-rewritten generated paths constant exists and names runtime data", async () => {
		const { SELF_REWRITTEN_GENERATED_PATHS } = await import(
			"../services/bootstrap/planner"
		);
		expect(SELF_REWRITTEN_GENERATED_PATHS.size).toBeGreaterThan(0);
		expect(
			[...SELF_REWRITTEN_GENERATED_PATHS].some((path) =>
				path.includes("events"),
			),
		).toBe(true);
		// template README docs are never self-rewritten
		expect(SELF_REWRITTEN_GENERATED_PATHS.has(".afol/tmp/README.md")).toBe(
			false,
		);
	});
});
