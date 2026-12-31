import { expect, test } from "bun:test";
import { listItems } from "../src/api";

test("listItems returns rows", () => {
	expect(listItems().length).toBe(4);
});
