import { describe, expect, test } from "bun:test";
import { mergePreservedHashes } from "../dev/generate-known-template-hashes";

describe("mergePreservedHashes", () => {
	test("keeps every hash already in the file and only adds", () => {
		const generated = {
			"AGENTS.md": { aaa: "111111111111" },
		};
		const existing = {
			"AGENTS.md": { bbb: "000000000000" },
			"docs/gone.md": { ccc: "222222222222" },
		};
		const merged = mergePreservedHashes(generated, existing);
		expect(Object.keys(merged["AGENTS.md"] ?? {})).toEqual(
			expect.arrayContaining(["aaa", "bbb"]),
		);
		expect(merged["docs/gone.md"]?.ccc).toBe("222222222222");
	});

	test("a hash whose commit does not exist survives regeneration", () => {
		// orphaned commits lose reachability; their hashes must persist anyway
		const orphanHash = "f".repeat(64);
		const merged = mergePreservedHashes(
			{},
			{ ".afol/adm/tools.json": { [orphanHash]: "deadbeefdead" } },
		);
		expect(merged[".afol/adm/tools.json"]?.[orphanHash]).toBe("deadbeefdead");
	});

	test("first-seen provenance of existing entries wins over regeneration", () => {
		const merged = mergePreservedHashes(
			{ "AGENTS.md": { aaa: "999999999999" } },
			{ "AGENTS.md": { aaa: "111111111111" } },
		);
		expect(merged["AGENTS.md"]?.aaa).toBe("111111111111");
	});
});
