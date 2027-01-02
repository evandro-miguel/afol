import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEMPLATE_FILES } from "../generated/template";
import { checkTemplateUpdate } from "../services/update/check";

type TemplateUpdatePath = keyof typeof DEFAULT_TEMPLATE_FILES & string;

function templateText(path: TemplateUpdatePath): string {
	const entry = DEFAULT_TEMPLATE_FILES[path];
	if (!entry) throw new Error(`Missing template entry: ${path}`);
	return Buffer.from(entry.contentBase64, "base64").toString("utf8");
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function mkRootWithModernManifest(): string {
	const root = mkdtempSync(join(tmpdir(), "marks-survive-"));
	mkdirSync(join(root, ".agents"), { recursive: true });
	const manifest = JSON.parse(
		templateText(".agents/manifest.json" as TemplateUpdatePath),
	) as {
		ownership: { "project-owned": string[] };
		managed_hashes?: Record<string, string>;
	};
	delete manifest.managed_hashes;
	writeFileSync(
		join(root, ".agents", "manifest.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
		"utf8",
	);
	writeFileSync(
		join(root, ".agents", "lock.json"),
		JSON.stringify({ schema_version: 1, revision: "old", locked: true }),
		"utf8",
	);
	return root;
}

function writeAt(root: string, path: string, content: string): void {
	mkdirSync(join(root, path.split("/").slice(0, -1).join("/")), {
		recursive: true,
	});
	writeFileSync(join(root, path), content, "utf8");
}

describe("owner marks survive upgrades", () => {
	test("a dir-covered hash-carrying edited file is preserved, not conflicted", () => {
		const root = mkRootWithModernManifest();
		try {
			// rule file: covered only by the .afol/adm folder entry, and the lock
			// carries a managed hash for it, copied from the template manifest.
			const path = ".afol/adm/rules/RULE-004-validation-linting.md";
			const tplManifest = JSON.parse(
				templateText(".agents/manifest.json" as TemplateUpdatePath),
			) as { managed_hashes?: Record<string, string> };
			const hash = tplManifest.managed_hashes?.[path];
			if (!hash) throw new Error("template lock hash missing for probe file");
			const lock = JSON.parse(
				readFileSync(join(root, ".agents", "lock.json"), "utf8"),
			) as Record<string, unknown>;
			lock.managed_hashes = { [path]: hash };
			writeFileSync(
				join(root, ".agents", "lock.json"),
				JSON.stringify(lock),
				"utf8",
			);
			writeAt(root, path, "owner-edited-rule\n");
			const result = checkTemplateUpdate(root);
			const op = result.operations.find((o) => o.path === path);
			expect(op?.kind).toBe("preserve-project-owned");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an exact-marked hash-carrying edited file is preserved too", () => {
		const root = mkRootWithModernManifest();
		try {
			const path = ".afol/adm/rules/RULE-004-validation-linting.md";
			const manifestPath = join(root, ".agents", "manifest.json");
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
				ownership: { "project-owned": string[] };
			};
			manifest.ownership["project-owned"].push(path);
			writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
			const tplManifest = JSON.parse(
				templateText(".agents/manifest.json" as TemplateUpdatePath),
			) as { managed_hashes?: Record<string, string> };
			const lock = JSON.parse(
				readFileSync(join(root, ".agents", "lock.json"), "utf8"),
			) as Record<string, unknown>;
			lock.managed_hashes = {
				[path]: tplManifest.managed_hashes?.[path] ?? "x",
			};
			writeFileSync(
				join(root, ".agents", "lock.json"),
				JSON.stringify(lock),
				"utf8",
			);
			writeAt(root, path, "owner-edited-rule\n");
			const result = checkTemplateUpdate(root);
			const op = result.operations.find((o) => o.path === path);
			expect(op?.kind).toBe("preserve-project-owned");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a project-owned mark on a generated path conflicts and names it", () => {
		const root = mkRootWithModernManifest();
		try {
			const path = ".afol/data/index/README.md";
			const manifestPath = join(root, ".agents", "manifest.json");
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
				ownership: { "project-owned": string[] };
			};
			manifest.ownership["project-owned"].push(path);
			writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
			writeAt(root, path, "owner-edited\n");
			const result = checkTemplateUpdate(root);
			const op = result.operations.find((o) => o.path === path);
			expect(op?.kind).toBe("conflict");
			expect(op?.reason).toContain("generated");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("manifest rewrite carryover", () => {
	test("owner project-owned additions survive a managed manifest write", async () => {
		const { safeManagedContent } = await import("../services/update/check");
		const source = JSON.stringify(
			{
				version: 2,
				commands: { status: ["s"] },
				ownership: { "project-owned": ["AGENTS.md"], generated: [] },
			},
			null,
			2,
		);
		const current = JSON.stringify(
			{
				version: 1,
				commands: { status: ["s"] },
				ownership: {
					"project-owned": [
						"AGENTS.md",
						"docs/telemetry/README.md",
						"junk/not-a-template-path.txt",
					],
					generated: [],
				},
			},
			null,
			2,
		);
		const written = JSON.parse(
			safeManagedContent(".agents/manifest.json", current, source),
		) as { ownership: { "project-owned": string[] } };
		expect(written.ownership["project-owned"]).toContain("AGENTS.md");
		expect(written.ownership["project-owned"]).toContain(
			"docs/telemetry/README.md",
		);
		// entries that name no template path are not carried over
		expect(written.ownership["project-owned"]).not.toContain(
			"junk/not-a-template-path.txt",
		);
	});
});
