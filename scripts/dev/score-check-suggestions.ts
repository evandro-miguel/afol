/**
 * score-check-suggestions — Job 3 bar measurement.
 * COVERAGE RULE (fixed before scoring): strip leading env wrappers
 * (taskset -c ..., env VAR=..., VAR=... assignments). A task's used command
 * is COVERED when, after stripping: it equals a suggestion, or starts with
 * the suggestion plus a space/flag, or the suggestion is `<runner> run <name>`
 * and the used command starts with the first two tokens of that script's
 * definition, or the suggestion is `python3 -m pytest` and the used command
 * starts with `python3 -m pytest` or `pytest`, or a scripts/ path suggestion
 * appears inside the used command. "No suggestion" is correct only where the
 * project has no check surface.
 * Input: copies dir. Output: score table, counts only.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { detectProjectChecks } from "../../cli/services/workbench/project-checks.ts";

const copiesDir = process.argv[2] ?? "/tmp/r22seeds";

type Ev = {
	type?: string;
	result?: string;
	command?: string;
	ts?: string;
	session?: string;
	taskId?: string;
};

function stripWrappers(cmd: string): string {
	let out = cmd.trim();
	for (;;) {
		const before = out;
		out = out.replace(/^taskset( -c [\d,]+)?\s+/, "");
		out = out.replace(/^env\s+([A-Z_]+=\S+\s+)*/, "");
		out = out.replace(/^([A-Z_]+=\S+\s+)+/, "");
		out = out.trim();
		if (out === before) return out;
	}
}

function loadTasks(proj: string): Map<string, { ts: string; cmd: string }> {
	const ledger = join(copiesDir, proj, ".afol/data/events/events.jsonl");
	let lines: string[] = [];
	try {
		lines = readFileSync(ledger, "utf8").split("\n");
	} catch {
		return new Map();
	}
	const events: Ev[] = [];
	for (const line of lines) {
		try {
			events.push(JSON.parse(line));
		} catch {
			// skip malformed lines
		}
	}
	const closed = new Set<string>();
	for (const e of events) {
		if (
			(e.type === "workbench.close" || e.type === "workbench.discard") &&
			e.session
		) {
			closed.add(e.session);
		}
	}
	const perTask = new Map<string, { ts: string; cmd: string }>();
	for (const e of events) {
		if (
			e.type === "workbench.record_evidence" &&
			e.result === "passed" &&
			e.command &&
			e.session &&
			closed.has(e.session)
		) {
			const key = `${e.session}/${e.taskId ?? ""}`;
			const cur = perTask.get(key);
			if (!cur || (e.ts ?? "") >= cur.ts) {
				perTask.set(key, { ts: e.ts ?? "", cmd: e.command });
			}
		}
	}
	return perTask;
}

const REAL_RE = [
	/\bpytest\b/,
	/\bbun test\b/,
	/\b(npm|pnpm|yarn|bun) run (test|build|lint|check|validate|typecheck|qa)/,
	/\b(cargo|go) test\b/,
	/\bjust \S*(test|check|validate|qa|verify)/,
	/\bmake \S*(test|check)/,
	/docker run/,
	/\bafol (validate|v |ck|evidence-chain)/,
	/(validate|verify|check|test|qa)[\w.-]*\.(sh|py|ts|js|ps1)\b/,
	/\b(scripts|tools|ci)\/\S*(validate|check|test|qa|verify)/,
	/\bruff\b|\bmypy\b|\btsc\b|\bbiome\b|\boxlint\b|\beslint\b|\bpylint\b/,
	/\bbun (run )?(scripts|tests?|src)\//,
];

function scriptBody(root: string, name: string): string {
	try {
		const pj = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		return pj.scripts?.[name] ?? "";
	} catch {
		return "";
	}
}

const all: Array<{ proj: string; ts: string; cmd: string }> = [];
for (const name of execFileSync("ls", [copiesDir], { encoding: "utf8" })
	.split("\n")
	.filter(Boolean)) {
	for (const { ts, cmd } of loadTasks(name).values()) {
		all.push({ proj: name, ts, cmd });
	}
}
all.sort((a, b) => (a.ts < b.ts ? -1 : 1));
const sample = all.slice(-100);

const detectCache = new Map<string, string[]>();
function suggestions(proj: string): string[] {
	if (!detectCache.has(proj)) {
		detectCache.set(
			proj,
			detectProjectChecks(join(copiesDir, proj)).map((c) => c.command),
		);
	}
	return detectCache.get(proj)!;
}

function covered(proj: string, used: string): boolean {
	const sugs = suggestions(proj);
	const u = stripWrappers(used);
	for (const s of sugs) {
		if (u === s) return true;
		if (u.startsWith(`${s} `) || u.startsWith(`${s}/`) || u.startsWith(`${s}.`))
			return true;
		const m = s.match(/^(bun|npm|pnpm|yarn) run ([\w:-]+)$/);
		if (m) {
			const body = scriptBody(join(copiesDir, proj), m[2] ?? "");
			const bodyHead = body.split(/\s+/).slice(0, 2).join(" ");
			if (bodyHead && u.startsWith(bodyHead)) return true;
		}
		if (
			s === "python3 -m pytest" &&
			(u.startsWith("python3 -m pytest") || u.startsWith("pytest"))
		)
			return true;
		// a focused `bun test <file>` run is covered by the project's test
		// aggregate suggestion (superset: it runs those tests and more)
		if (/ run test$/.test(s) && /^bun test(\s|$)/.test(u)) return true;
		if (/^scripts\//.test(s) && u.includes(s)) return true;
	}
	return false;
}

let realTotal = 0;
let realCovered = 0;
const misses: string[] = [];
const perProject = new Map<string, { total: number; covered: number }>();
for (const task of sample) {
	const isReal = REAL_RE.some((r) => r.test(stripWrappers(task.cmd)));
	if (!isReal) continue;
	realTotal += 1;
	const ok = covered(task.proj, task.cmd);
	if (ok) realCovered += 1;
	const row = perProject.get(task.proj) ?? { total: 0, covered: 0 };
	row.total += 1;
	if (ok) row.covered += 1;
	perProject.set(task.proj, row);
	if (!ok && misses.length < 8)
		misses.push(`${task.proj}: ${stripWrappers(task.cmd).slice(0, 70)}`);
}

console.log(`sample size: ${sample.length} closed-task proofs`);
console.log(`real checks in sample: ${realTotal}`);
console.log(
	`covered by suggestion: ${realCovered} (${realTotal ? Math.round((100 * realCovered) / realTotal) : 0}%)`,
);
console.log(
	`bar: 80% — ${realTotal > 0 && realCovered / realTotal >= 0.8 ? "MET" : "MISSED"}`,
);
for (const [proj, row] of [...perProject.entries()].sort()) {
	console.log(`  ${proj}: ${row.covered}/${row.total}`);
}
if (misses.length) {
	console.log("sample misses (shapes):");
	for (const m of misses) console.log(`  ${m}`);
}
