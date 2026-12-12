import { afterEach, beforeEach } from "bun:test";

// These fixtures model an interactive invocation, even on a hosted runner.
// CI contract cases set their own variables inside the test.
export function useLocalSessionFixture(): void {
	const keys = ["CI", "AFOL_CI", "AFOL_SESSION"] as const;
	const saved = new Map<string, string | undefined>();
	beforeEach(() => {
		for (const key of keys) {
			saved.set(key, process.env[key]);
			delete process.env[key];
		}
	});
	afterEach(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		saved.clear();
	});
}
