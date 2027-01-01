import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_LEDGER_LIMITS } from "../services/events/ledger";
import { assertLedgerRoom } from "../services/events/ledger-room";
import { recordEvidence } from "../services/workbench/lifecycle";

const CLI = join(import.meta.dir, "..", "main.ts");

function runCli(root: string, args: string[]): string {
	const result = spawnSync(process.execPath, [CLI, ...args], {
		cwd: root,
		encoding: "utf8",
	});
	if (result.status !== 0)
		throw new Error(
			`${args.join(" ")} failed: ${result.stdout}${result.stderr}`,
		);
	return result.stdout ?? "";
}

function fillerRecord(padLength: number, id: string): Record<string, unknown> {
	return {
		id,
		ts: "2027-01-01T00:00:00.000Z",
		source: "cli-workbench",
		type: "workbench.append_log",
		session: "fill",
		detail: { pad: "x".repeat(padLength) },
	};
}

function fillLedgerToBytes(root: string, targetBytes: number): void {
	const path = join(root, ".afol", "data", "events", "events.jsonl");
	mkdirSync(join(path, ".."), { recursive: true });
	const size = existsSync(path) ? statSync(path).size : 0;
	const remaining = targetBytes - size;
	const baseLength = Buffer.byteLength(
		`${JSON.stringify(fillerRecord(0, `WSE-race-fill-${targetBytes}`))}\n`,
	);
	const finalLine = `${JSON.stringify(fillerRecord(remaining - baseLength, `WSE-race-fill-${targetBytes}`))}\n`;
	if (Buffer.byteLength(finalLine) !== remaining)
		throw new Error("race filler length mismatch");
	appendFileSync(path, finalLine, "utf8");
	if (statSync(path).size !== targetBytes)
		throw new Error("race filler byte target mismatch");
}

// Frozen race measurement from round 9: after a successful preflight, another
// writer can consume the remaining room. The durable evidence append still
// precedes the swallowed event-ledger failure. Do not fix in this round.
test.failing("a post-preflight ledger race cannot strand evidence without its event", () => {
	const root = mkdtempSync(join(tmpdir(), "afol-ledger-race-"));
	try {
		runCli(root, ["init"]);
		const created = runCli(root, [
			"n",
			"race fixture",
			"-t",
			"synthetic",
			"--no-spec-required",
			"--reason",
			"fixture",
		]);
		const session = created.match(/session created: (\S+)/)?.[1];
		if (!session) throw new Error(`missing session id: ${created}`);
		writeFileSync(join(root, "app.ts"), "export const value = 1;\n");
		fillLedgerToBytes(root, EVENT_LEDGER_LIMITS.maxBytes - 20_000);
		assertLedgerRoom(root, "finish");
		// Simulate the concurrent writer that consumes the finish reserve after
		// this command's read-only preflight but before its durable mutation.
		fillLedgerToBytes(root, EVENT_LEDGER_LIMITS.maxBytes - 100);
		const entry = recordEvidence(root, {
			session,
			taskId: "T-01",
			command: "test -f app.ts",
			result: "passed",
		});
		expect(entry.warnings?.join("\n")).toContain("failed after durable commit");
		const ledgerText = readFileSync(
			join(root, ".afol", "data", "events", "events.jsonl"),
			"utf8",
		);
		expect(ledgerText.includes(entry.id)).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
