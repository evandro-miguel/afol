import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KERNEL = process.argv[2] ?? `${process.cwd()}/cli/main.ts`;

function setup(): { root: string; env: NodeJS.ProcessEnv } {
	const root = mkdtempSync(join(tmpdir(), "r36seq-"));
	const home = mkdtempSync(join(tmpdir(), "r36home-"));
	mkdirSync(join(root, ".agents"), { recursive: true });
	writeFileSync(join(root, ".agents", "config.json"), JSON.stringify({
		schema_version: 1,
		paths: {
			agents_dir: ".agents", mutable_dir: ".afol", wb_dir: ".afol/wb",
			active_session_file: ".afol/wb/.active_session", data_dir: ".afol/data",
			data_index_dir: ".afol/data/index", events_file: ".afol/data/events/events.jsonl",
		},
	}));
	writeFileSync(join(root, ".agents", "lock.json"), JSON.stringify({ schema_version: 1, locked: true }));
	spawnSync("git", ["init", "-q", "."], { cwd: root });
	spawnSync("git", ["-c","user.email=t@t","-c","user.name=t","commit", "-q", "--allow-empty", "-m", "init"], { cwd: root });
	const env = { ...process.env, HOME: home, CI: "1", AGENT: "1" };
	return { root, env };
}

function afol(root: string, env: NodeJS.ProcessEnv, args: string[]): { rc: number; out: string } {
	const r = spawnSync("bun", [KERNEL, ...args], { cwd: root, env, encoding: "utf8", timeout: 60000 });
	return { rc: r.status ?? -1, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

// ---- REAL SEQUENCE: guessed waiver id then correct flow ----
const { root, env } = setup();
let steps: Array<[string, number, number]> = [];
const push = (label: string, r: { rc: number; out: string }) => steps.push([label, r.rc, Buffer.byteLength(r.out)]);

let r = afol(root, env, ["n", "first-minute-test", "-t", "T-01 first task"]);
push("n (no waiver flags)", r);
const session = r.out.match(/session created: (\S+)/)?.[1] ?? "";
// agent guesses wrong id — should fail rc 2 but with pasteable hint
const wrong = session.replace(/(\d{6}_\d{2})\d{2}/, "$199");
r = afol(root, env, ["gov", "rs", "-S", wrong, "--no-spec-required", "--reason", "x"]);
push("gov rs GUESSED id", r);
const hintPasteable = r.out.includes("afol gov rs") && !r.out.includes("...");
// recovery: rs with no -S uses the bound session
r = afol(root, env, ["gov", "rs", "--no-spec-required", "--reason", "spec not needed for test"]);
push("gov rs bound (no -S)", r);
r = afol(root, env, ["st", "-S", session, "T-01"]);
push("st first", r);
r = afol(root, env, ["st", "-S", session, "T-01"]);
push("st DUPLICATE", r);
r = afol(root, env, ["d", "T-01", "-x", "bun --version"]);
push("d", r);
const pendingLines = (r.out.match(/pending_spec/g) ?? []).length;
console.log("session:", session);
for (const [label, rc, bytes] of steps) console.log(`${label}: rc=${rc} bytes=${bytes}`);
console.log("hint pasteable:", hintPasteable);
console.log("d output pending_spec mentions:", pendingLines, "| question line:", /question: /.test(r.out));
console.log("TOTAL bytes:", steps.reduce((a, s) => a + s[2], 0));
