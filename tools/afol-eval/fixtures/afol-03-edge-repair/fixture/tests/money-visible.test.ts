import { expect, test } from "bun:test";
import { parseMoneyToCents } from "../src/money";

test("parses a normal positive amount", () => {
	expect(parseMoneyToCents("12.34")).toBe(1234);
});
