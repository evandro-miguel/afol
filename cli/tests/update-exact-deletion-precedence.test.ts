import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTemplateUpdate } from "../services/update/check";

// A folder project-owned entry must not shadow an exact project-owned entry
// for a deleted file: the exact mark names the owner's own deletion decision,
// and round 20/21 established that exact owner marks always win.
test("exact project-owned mark protects a deletion despite folder coverage", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-exact-del-"));
	mkdirSync(join(root, ".agents"), { recursive: true });
	const templatePath = ".afol/adm/rules/RULE-004-validation-linting.md";
	writeFileSync(
		join(root, ".agents", "lock.json"),
		`${JSON.stringify({ schema_version: 1, revision: "0.0.0-test" }, null, 2)}\n`,
		"utf8",
	);
	writeFileSync(
		join(root, ".agents", "manifest.json"),
		`${JSON.stringify(
			{
				version: 1,
				kernel: "agentic-cli-ts",
				ownership: {
					"project-owned": [templatePath, ".afol/adm"],
				},
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	// The file itself is deleted: it simply does not exist in the project.
	const result = checkTemplateUpdate(root);
	const op = result.operations.find((entry) => entry.path === templatePath);
	expect(op?.kind).toBe("preserve-project-owned");
	expect((op as { reason?: string })?.reason).toBe(
		"manifest-owner-project-owned-missing",
	);
});
