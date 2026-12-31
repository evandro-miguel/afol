import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";

const [runDirArg, outDirArg] = process.argv.slice(2);
if (!runDirArg || !outDirArg) {
	console.error(
		"usage: bun run tools/afol-eval/export-evidence.ts <run-dir> <out-dir>",
	);
	process.exit(2);
}
const runDir = runDirArg.replace(/\/$/, "");
const outDir = outDirArg;
const runId = basename(runDir);
mkdirSync(outDir, { recursive: true });

for (const name of [
	"summary.json",
	"comparison.json",
	"trials.csv",
	"scorecard.html",
]) {
	const source = join(runDir, name);
	if (existsSync(source))
		copyFileSync(source, join(outDir, `${runId}-${name}`));
}

function redactEvidenceText(content: string): string {
	return content
		.replace(/(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,})/g, "[redacted]")
		.replace(/\/home\/[A-Za-z0-9._-]+\//g, "[home]/")
		.replace(/\/Users\/[A-Za-z0-9._-]+\//g, "[home]/");
}

function sha256(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

function walk(root: string): string[] {
	const output: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const absolute = join(root, entry.name);
		if (entry.isDirectory()) output.push(...walk(absolute));
		else if (entry.isFile()) output.push(absolute);
	}
	return output;
}

const files: {
	path: string;
	sha256: string;
	bytes: number;
	content: string;
}[] = [];
for (const absolute of walk(runDir).sort()) {
	const path = relative(runDir, absolute).replaceAll("\\", "/");
	if (
		path.startsWith("workspace/") ||
		path.startsWith("runtime/") ||
		path.includes("/workspace/") ||
		path === "trials.json"
	)
		continue;
	const data = readFileSync(absolute);
	if (data.byteLength > 1024 * 1024 || data.includes(0)) continue;
	let content: string;
	try {
		content = new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		continue;
	}
	if (statSync(absolute).size !== data.byteLength) continue;
	const redacted = redactEvidenceText(content);
	const redactedData = Buffer.from(redacted, "utf8");
	files.push({
		path,
		sha256: sha256(redactedData),
		bytes: redactedData.byteLength,
		content: redacted,
	});
}
const bundle = {
	schema_version: "afol_eval_evidence_bundle_v1",
	run_id: runId,
	file_count: files.length,
	notes: [
		"copied fixture workspaces and duplicated runtime binaries are excluded; embedded text is redacted adapter/grader evidence; hashes cover the embedded redacted text",
	],
	files,
};
writeFileSync(
	join(outDir, `${runId}-evidence-bundle.json`),
	JSON.stringify(bundle),
);
console.log(JSON.stringify({ run_id: runId, file_count: files.length }));
