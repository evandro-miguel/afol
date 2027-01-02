import { expect, test } from "bun:test";
import {
	AFOL_OWNED_LOCK_KEYS,
	AFOL_OWNED_MANIFEST_KEYS,
	mergeManagedJson,
} from "../services/update/check.ts";

const sourceManifest = JSON.stringify(
	{
		version: 2,
		kernel: "agentic-cli-ts",
		optional: true,
		allowed_payload: 20000,
		command_stability: { status: "stable" },
		commands: { status: ["s", "status"] },
		managed_hashes: { "rules/README.md": "abc" },
		ownership: {
			"project-owned": [".afol/adm", ".agents/manifest.json"],
			generated: [".afol/data/events"],
		},
	},
	null,
	2,
);

test("AFOL-owned manifest keys are listed in one constant", () => {
	expect([...AFOL_OWNED_MANIFEST_KEYS].sort()).toEqual(
		[
			"allowed_payload",
			"command_stability",
			"commands",
			"kernel",
			"managed_hashes",
			"optional",
			"version",
		].sort(),
	);
	expect([...AFOL_OWNED_LOCK_KEYS].sort()).toEqual(
		["locked", "schema_version"].sort(),
	);
});

test("merge keeps owner custom keys, nested keys, key order and project-owned entries", () => {
	const current = `{
  "owner-custom-key": {"nested": "owner-value"},
  "version": 2,
  "kernel": "agentic-cli-ts",
  "zz-owner-key": [1, 2],
  "commands": { "status": ["s", "status"] },
  "ownership": {
    "project-owned": [".afol/adm", ".agents/manifest.json", "owner-extra-a", "owner-extra-b", "owner-extra-c"],
    "custom-owner-type": ["x"]
  }
}
`;
	const merge = mergeManagedJson(
		".agents/manifest.json",
		current,
		sourceManifest,
	);
	expect(merge.invalidJson).toBe(false);
	expect(merge.keyConflicts).toEqual([]);
	const merged = JSON.parse(merge.merged) as Record<string, unknown>;
	expect(merged["owner-custom-key"]).toEqual({ nested: "owner-value" });
	expect(merged["zz-owner-key"]).toEqual([1, 2]);
	const ownership = merged.ownership as Record<string, string[]>;
	for (const entry of ["owner-extra-a", "owner-extra-b", "owner-extra-c"]) {
		expect(ownership["project-owned"]).toContain(entry);
	}
	expect(ownership["project-owned"]).toContain(".afol/adm");
	expect(ownership["custom-owner-type"]).toEqual(["x"]);
	// AFOL-owned keys take the new value
	expect(merged.version).toBe(2);
	expect(merged.allowed_payload).toBe(20000);
	// key order: owner keys keep their original positions
	const keys = Object.keys(merged);
	expect(keys.indexOf("owner-custom-key")).toBeLessThan(
		keys.indexOf("version"),
	);
	expect(keys[0]).toBe("owner-custom-key");
});

test("merge reports one conflict per owner-invented AFOL-owned key value", () => {
	const current = JSON.stringify({
		version: 2,
		commands: { status: ["owner", "invented"] },
		kernel: "agentic-cli-ts",
	});
	const merge = mergeManagedJson(
		".agents/manifest.json",
		current,
		sourceManifest,
	);
	expect(merge.keyConflicts.length).toBe(1);
	expect(merge.keyConflicts[0]?.key).toBe("commands");
	expect(merge.keyConflicts[0]?.newValue).toEqual({ status: ["s", "status"] });
});

test("missing AFOL-owned keys merge silently", () => {
	const current = JSON.stringify({ "owner-key": true });
	const merge = mergeManagedJson(
		".agents/manifest.json",
		current,
		sourceManifest,
	);
	expect(merge.keyConflicts).toEqual([]);
	expect((JSON.parse(merge.merged) as { version: number }).version).toBe(2);
	expect(
		(JSON.parse(merge.merged) as Record<string, unknown>)["owner-key"],
	).toBe(true);
});

test("invalid current JSON stops the merge", () => {
	const merge = mergeManagedJson(
		".agents/manifest.json",
		"{not json",
		sourceManifest,
	);
	expect(merge.invalidJson).toBe(true);
});

test("lock merge preserves project and custom keys, merges managed_hashes", () => {
	const current = JSON.stringify({
		revision: "old",
		project: "owner-project-id",
		"owner-lock-key": 42,
		managed_hashes: { "owner-extra": "hash1", shared: "owner-old" },
	});
	const source = JSON.stringify({
		revision: "new",
		project: "template-project",
		schema_version: 3,
		managed_hashes: { shared: "template-new", added: "hash2" },
	});
	const merge = mergeManagedJson(".agents/lock.json", current, source);
	expect(merge.keyConflicts).toEqual([]);
	const merged = JSON.parse(merge.merged) as Record<string, unknown>;
	expect(merged.project).toBe("owner-project-id");
	expect(merged["owner-lock-key"]).toBe(42);
	expect(merged.revision).toBe("new");
	const hashes = merged.managed_hashes as Record<string, string>;
	expect(hashes["owner-extra"]).toBe("hash1");
	expect(hashes.shared).toBe("template-new");
	expect(hashes.added).toBe("hash2");
});

test("custom content survives three merge rounds with CRLF and owner key order", () => {
	// CRLF line endings, an owner's own key order, a custom top-level key, a
	// nested custom key and three project-owned entries.
	const crlf = (text: string): string => text.replace(/\n/g, "\r\n");
	const ownerText = crlf(`{
  "z-owner-key": "last-on-purpose",
  "owner-custom-key": {"nested": {"deep": "owner-value"}},
  "version": 2,
  "kernel": "agentic-cli-ts",
  "commands": {"status": ["s", "status"]},
  "ownership": {
    "project-owned": ["owner-extra-a", "owner-extra-b", "owner-extra-c"]
  }
}
`);
	let current = ownerText;
	for (let round = 0; round < 3; round += 1) {
		const merge = mergeManagedJson(
			".agents/manifest.json",
			current,
			sourceManifest,
		);
		expect(merge.invalidJson).toBe(false);
		expect(merge.keyConflicts).toEqual([]);
		const merged = JSON.parse(merge.merged) as Record<string, unknown>;
		expect(merged["owner-custom-key"]).toEqual({
			nested: { deep: "owner-value" },
		});
		expect(merged["z-owner-key"]).toBe("last-on-purpose");
		const ownership = merged.ownership as Record<string, string[]>;
		for (const entry of ["owner-extra-a", "owner-extra-b", "owner-extra-c"]) {
			expect(ownership["project-owned"]).toContain(entry);
		}
		// Owner key order survives: the owner's first keys stay first.
		const keys = Object.keys(merged);
		expect(keys[0]).toBe("z-owner-key");
		expect(keys[1]).toBe("owner-custom-key");
		current = merge.merged;
	}
	// Third-round output is the fixed point: a further merge changes nothing.
	const fourth = mergeManagedJson(
		".agents/manifest.json",
		current,
		sourceManifest,
	);
	expect(fourth.merged).toBe(current);
});
