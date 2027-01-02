import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkTemplateUpdate } from "../services/update/check";

// A path the new template declares generated is generated even when the old
// project manifest does not list it yet: AFOL rewrites it on every upgrade,
// so owner text there can never be protected by a project-owned mark. The
// conflict must be the generated kind (move aside or delete), never the kind
// whose resolution adds a mark the next upgrade would refuse.
test("template-generated paths classify as generated on first upgrade too", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-gen-first-"));
	mkdirSync(join(root, ".agents"), { recursive: true });
	mkdirSync(join(root, ".afol", "tmp"), { recursive: true });
	writeFileSync(
		join(root, ".afol", "tmp", "README.md"),
		"owner text never in any template\n",
		"utf8",
	);
	writeFileSync(
		join(root, ".agents", "lock.json"),
		`${JSON.stringify({ schema_version: 1, revision: "0.0.0-test" }, null, 2)}\n`,
		"utf8",
	);
	writeFileSync(
		join(root, ".agents", "manifest.json"),
		`${JSON.stringify({ version: 1, kernel: "agentic-cli-ts", ownership: {} }, null, 2)}\n`,
		"utf8",
	);
	const result = checkTemplateUpdate(root);
	const op = result.operations.find(
		(entry) => entry.path === ".afol/tmp/README.md",
	);
	expect(op?.kind).toBe("conflict");
	expect((op as { reason?: string })?.reason).toBe(
		"generated-unrecognized-content",
	);
});
