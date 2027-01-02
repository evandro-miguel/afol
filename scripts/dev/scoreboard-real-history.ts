// Real-history scoreboard — how to use, in ten lines:
// 1. Copy the .afol-carrying projects you want to measure into one folder
//    (one subfolder per project). Never point this at live projects.
// 2. Run: bun run scripts/dev/scoreboard-real-history.ts <that-folder>
// 3. Section one: per project and week — closed sessions, afol calls,
//    failed calls, and calls made after the work was already proven.
// 4. Section two: failure shapes from real evidence, ranked by wasted
//    calls, plus repeat-execution waste (same task+command re-run).
// 5. Only counts and first-word command shapes are printed. Task text,
//    paths and project content never leave the copies.
// 6. A shape is a guess from the command's first words; treat borderline
//    rows as approximations, not verdicts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Ev = {
	ts: string;
	source?: string;
	type?: string;
	event_type?: string;
	session?: string;
	session_id?: string;
	task_id?: string;
	cmd_type?: string;
	outcome?: string;
};

const copiesDir = process.argv[2];
if (!copiesDir) {
	console.error(
		"usage: bun run scripts/dev/scoreboard-real-history.ts <copies-dir>",
	);
	process.exit(2);
}

function weekOf(ts: string): string {
	const d = new Date(ts);
	const jan4 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
	const week = Math.ceil(
		((d.getTime() - jan4.getTime()) / 86400000 + jan4.getUTCDay() + 1) / 7,
	);
	return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

const lifecycleCmds = new Set([
	"new",
	"start",
	"done",
	"close",
	"st",
	"d",
	"c",
	"n",
	"gov",
	"qt",
	"evidence",
]);

type ShapeRow = { shape: string; times: number; examples: Set<string> };
const shapes = new Map<string, ShapeRow>();
function addShape(shape: string, example: string) {
	const row = shapes.get(shape) ?? {
		shape,
		times: 0,
		examples: new Set<string>(),
	};
	row.times += 1;
	if (row.examples.size < 3) row.examples.add(example);
	shapes.set(shape, row);
}

function shapeOf(cmdType: string): { shape: string; example: string } {
	if (/^[A-Z][a-z]/.test(cmdType) || cmdType.includes(" "))
		return {
			shape: "prose first word executed as check",
			example: cmdType.slice(0, 24),
		};
	if (/[/\\]/.test(cmdType) && /\.(exe|bat|cmd|ps1)$/i.test(cmdType))
		return {
			shape: "windows binary path as first word",
			example: "<path>.exe",
		};
	if (/^\d+$/.test(cmdType))
		return { shape: "pasted test-output line executed", example: "<number>" };
	if (/\.(py|sh|ts|js)$/.test(cmdType))
		return { shape: "script path without interpreter", example: "<script>" };
	return {
		shape: `unknown command: ${cmdType.slice(0, 20)}`,
		example: cmdType.slice(0, 20),
	};
}

let headerPrinted = false;
const projectRows: string[] = [];
for (const entry of readdirSync(copiesDir)) {
	const eventsPath = join(
		copiesDir,
		entry,
		".afol",
		"data",
		"events",
		"events.jsonl",
	);
	if (!existsSync(eventsPath)) continue;
	const lines = readFileSync(eventsPath, "utf8").split("\n").filter(Boolean);
	const tel: Ev[] = [];
	for (const line of lines) {
		try {
			const e = JSON.parse(line) as Ev;
			if (e.source === "afol-cli") tel.push(e);
		} catch {
			/* skip */
		}
	}
	if (tel.length === 0) continue;
	if (!headerPrinted) headerPrinted = true;

	// sessions
	const sessions = new Map<string, Ev[]>();
	for (const e of tel) {
		const sid = e.session_id ?? "unknown";
		const list = sessions.get(sid) ?? [];
		list.push(e);
		sessions.set(sid, list);
	}
	let closed = 0;
	let totalCalls = 0;
	let failedCalls = 0;
	let postProof = 0;
	const weekAgg = new Map<
		string,
		{ sessions: number; calls: number; failed: number }
	>();
	for (const [, evs] of sessions) {
		evs.sort((a, b) => a.ts.localeCompare(b.ts));
		const hasEnd = evs.some((e) => e.event_type === "session_end");
		if (!hasEnd) continue;
		closed += 1;
		// a "call" is a lifecycle marker or a tool execution attempt
		const calls = evs.length;
		totalCalls += calls;
		const fails = evs.filter((e) => e.outcome === "failure");
		failedCalls += fails.length;
		// calls after last task_complete before session_end, excluding the end itself
		const completes = evs
			.map((e, i) =>
				e.event_type === "task_complete" && e.outcome !== "failure" ? i : -1,
			)
			.filter((i) => i >= 0);
		if (completes.length > 0) {
			const lastComplete = Math.max(...completes);
			const endIdx = evs.findIndex((e) => e.event_type === "session_end");
			postProof += Math.max(0, endIdx - lastComplete - 1);
		}
		const wk = weekOf(evs[0]?.ts ?? "");
		const agg = weekAgg.get(wk) ?? { sessions: 0, calls: 0, failed: 0 };
		agg.sessions += 1;
		agg.calls += calls;
		agg.failed += fails.length;
		weekAgg.set(wk, agg);
		// failure shapes
		for (const f of fails) {
			if (f.event_type === "tool_exec" && f.cmd_type) {
				const { shape, example } = shapeOf(f.cmd_type);
				addShape(shape, example);
			} else {
				addShape(
					`lifecycle failure: ${f.event_type ?? "unknown"}`,
					f.cmd_type ?? "?",
				);
			}
		}
	}
	const weekLines = [...weekAgg.entries()]
		.sort()
		.map(
			([w, a]) =>
				`    ${w}: ${a.sessions} sessions, ${a.calls} calls, ${a.failed} failed`,
		);
	projectRows.push(
		`## ${entry}\n  closed sessions: ${closed}, calls: ${totalCalls}, failed: ${failedCalls}, post-proof calls: ${postProof}\n${weekLines.join("\n")}`,
	);
}

console.log("# Real-history scoreboard (counts and command shapes only)\n");
console.log(projectRows.join("\n\n"));
// ---- evidence-file based analysis (the richer half) ----

const KNOWN = new Set(
	"bun bunx npm npx node python python3 pytest py uv ruff git cargo make just docker rg grep cat ls test bash sh echo cd curl wget jq go rustc pip pip3 php ruby java mvn dotnet cmake diff mkdir rm cp mv touch tar unzip head tail sort uniq wc find sed awk perl sqlite3 tmux ffmpeg openssl ssh scp rsync yarn pnpm deno gcc g++ ninja ps kill top df du mount ping ss ip dig nc powershell pwsh cmd where which type file stat chmod chown ln xargs timeout watch true false env eval exec sudo id whoami uname hostname date sleep gzip zip nodejs tsc eslint prettier biome jest vitest mocha playwright".split(
		" ",
	),
);
function classifyEvidence(cmd: string): string {
	const toks = cmd.split(/\s+/);
	if (toks.length === 0) return "empty";
	const first = toks[0] ?? "";
	if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first))
		return "plausible command, ran and failed";
	if (/(&&|\|\||(?<![|])\|(?![|])|;)/.test(cmd))
		return "shell operator in command line";
	if (KNOWN.has(first.toLowerCase()))
		return "plausible command, ran and failed";
	if (first.includes("\\")) return "windows path on this machine";
	if (/\.(exe|bat|cmd|ps1)$/i.test(first))
		return "windows path on this machine";
	if (/\.(py|sh|ps1|ts|js)$/.test(first) && /[/]/.test(first))
		return "script path without interpreter";
	if (/[/]/.test(first)) return "plausible command, ran and failed";
	if (/^[A-Z]/.test(first)) return "prose pasted as check command";
	return "unknown first word (tool missing or prose)";
}

type EvShapeRow = { shape: string; times: number };
const evShapes = new Map<string, EvShapeRow>();
let totalFailedEvidence = 0;
let repeatWaste = 0;
for (const entry of readdirSync(copiesDir)) {
	const wbDir = join(copiesDir, entry, ".afol", "wb");
	if (!existsSync(wbDir)) continue;
	let sessionDirs: string[] = [];
	try {
		sessionDirs = readdirSync(wbDir);
	} catch {
		continue;
	}
	for (const sess of sessionDirs) {
		const evFile = join(wbDir, sess, ".evidence.jsonl");
		if (!existsSync(evFile)) continue;
		const seen = new Set<string>();
		for (const line of readFileSync(evFile, "utf8").split("\n")) {
			if (!line) continue;
			let e: { command?: string; result?: string; task_id?: string };
			try {
				e = JSON.parse(line);
			} catch {
				continue;
			}
			const key = `${e.task_id}|${e.command}`;
			if (seen.has(key) && (e.result === "passed" || e.result === "failed"))
				repeatWaste += 1;
			seen.add(key);
			if (e.result !== "failed") continue;
			totalFailedEvidence += 1;
			const shape = classifyEvidence(e.command ?? "");
			const row = evShapes.get(shape) ?? { shape, times: 0 };
			row.times += 1;
			evShapes.set(shape, row);
		}
	}
}

console.log("\n# Evidence failure shapes (counts only) and repeat waste\n");
console.log(
	`total failed evidence entries: ${totalFailedEvidence}; repeat-execution waste (same task+command beyond first): ${repeatWaste}\n`,
);
console.log("| shape | times seen |");
console.log("|---|---|");
for (const r of [...evShapes.values()].sort((a, b) => b.times - a.times))
	console.log(`| ${r.shape} | ${r.times} |`);

console.log("\n# Failure shapes by cost (failed calls)\n");
const rows = [...shapes.values()]
	.sort((a, b) => b.times - a.times)
	.slice(0, 10);
console.log("| shape | times seen | example first words |");
console.log("|---|---|---|");
for (const r of rows)
	console.log(`| ${r.shape} | ${r.times} | ${[...r.examples].join(", ")} |`);
