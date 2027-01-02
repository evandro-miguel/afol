/**
 * Generates cli/services/bootstrap/known-template-hashes.json: every sha256
 * every template file ever had in this repository's git history, keyed by the
 * runtime path it installs to. Provenance is the first commit that introduced
 * each content version. Only hashes and commit ids are stored, never contents.
 *
 * Usage: bun run cli/dev/generate-known-template-hashes.ts [--check]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const TEMPLATE_ROOT = "src/project-template";
const OUT_PATH = "cli/services/bootstrap/known-template-hashes.json";

function walk(dir: string): string[] {
	const entries: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) entries.push(...walk(full));
		else entries.push(full);
	}
	return entries.sort();
}

function sha256Hex(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function git(args: string[], cwd?: string): string {
	return execFileSync("git", args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		...(cwd ? { cwd } : {}),
	});
}

/**
 * Extra history roots come from AFOL_EXTRA_TEMPLATE_HISTORY (colon-separated
 * repo paths) or trailing `-- <path>` arguments. Projects scaffolded before
 * the public repository existed carry template versions whose bytes only
 * appear in the predecessor repository's history; only their hashes ship.
 */
function extraHistoryRepos(): string[] {
	const fromEnv = (process.env.AFOL_EXTRA_TEMPLATE_HISTORY ?? "")
		.split(":")
		.map((entry) => entry.trim())
		.filter(Boolean);
	const fromArgv = process.argv
		.slice(2)
		.filter((entry) => entry !== "--check" && entry.includes("/"));
	return [...fromEnv, ...fromArgv];
}

const MANAGED_JSON_PATHS = [
	".agents/manifest.json",
	".agents/lock.json",
] as const;
const VALUES_OUT_PATH = "cli/services/update/known-legacy-managed-values.json";

/** Canonical JSON: object keys sorted recursively, so equal values hash equal. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
	}
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>).sort(
			([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
		);
		return `{${entries
			.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

export function canonicalValueHash(value: unknown): string {
	return createHash("sha256")
		.update(canonicalJson(value), "utf8")
		.digest("hex");
}

/**
 * Collects every top-level value `.agents/manifest.json` and
 * `.agents/lock.json` ever held in template history, stored as canonical
 * sha256 hashes per key. A value the owner did not invent — pure version
 * drift — is recognised here and merges silently; anything else is owner
 * text and stays a conflict. Only hashes ship, never contents.
 */
export function collectKnownManagedValues(
	extraRepos: string[] = [],
): Record<string, Record<string, string[]>> {
	const repos: Array<string | undefined> = [undefined, ...extraRepos];
	const result: Record<string, Record<string, Set<string>>> = {};
	for (const runtimePath of MANAGED_JSON_PATHS) {
		const perKey: Record<string, Set<string>> = {};
		for (const repo of repos) {
			for (const candidate of [
				runtimePath,
				`${TEMPLATE_ROOT}/${runtimePath}`,
			]) {
				let log = "";
				try {
					log = git(["log", "--all", "--format=%H", "--", candidate], repo);
				} catch {
					continue;
				}
				for (const commit of log.split("\n").filter(Boolean)) {
					let content: Buffer;
					try {
						content = execFileSync(
							"git",
							["-C", repo ?? ".", "show", `${commit}:${candidate}`],
							{
								maxBuffer: 64 * 1024 * 1024,
							},
						);
					} catch {
						continue;
					}
					let parsed: unknown;
					try {
						parsed = JSON.parse(content.toString("utf8"));
					} catch {
						continue;
					}
					if (
						parsed === null ||
						typeof parsed !== "object" ||
						Array.isArray(parsed)
					) {
						continue;
					}
					for (const [key, value] of Object.entries(
						parsed as Record<string, unknown>,
					)) {
						const hashes = perKey[key] ?? new Set<string>();
						hashes.add(canonicalValueHash(value));
						perKey[key] = hashes;
					}
				}
			}
		}
		result[runtimePath] = Object.fromEntries(
			Object.entries(perKey).map(([key, hashes]) => [key, hashes]),
		);
	}
	return Object.fromEntries(
		Object.entries(result).map(([path, perKey]) => [
			path,
			Object.fromEntries(
				Object.entries(perKey).map(([key, hashes]) => [
					key,
					[...hashes].sort(),
				]),
			),
		]),
	);
}

/** Values already in the file survive regeneration, like the path hashes. */
export function mergePreservedValues(
	generated: Record<string, Record<string, string[]>>,
	existing: Record<string, Record<string, string[]>>,
): Record<string, Record<string, string[]>> {
	const out: Record<string, Record<string, string[]>> = {};
	const paths = new Set([...Object.keys(generated), ...Object.keys(existing)]);
	for (const path of paths) {
		const keys = new Set([
			...Object.keys(generated[path] ?? {}),
			...Object.keys(existing[path] ?? {}),
		]);
		const perKey: Record<string, string[]> = {};
		for (const key of keys) {
			perKey[key] = [
				...new Set([
					...(generated[path]?.[key] ?? []),
					...(existing[path]?.[key] ?? []),
				]),
			].sort();
		}
		out[path] = perKey;
	}
	return out;
}

export function collectKnownTemplateHashes(
	extraRepos: string[] = [],
): Record<string, Record<string, string>> {
	const runtimePaths = walk(TEMPLATE_ROOT).map((full) =>
		relative(TEMPLATE_ROOT, full).split("\\").join("/"),
	);
	const repos: Array<string | undefined> = [undefined, ...extraRepos];
	const result: Record<string, Record<string, string>> = {};
	for (const runtimePath of runtimePaths) {
		const versions = new Map<string, string>(); // sha256 -> first commit
		for (const repo of repos) {
			for (const candidate of [
				runtimePath,
				`${TEMPLATE_ROOT}/${runtimePath}`,
			]) {
				let log = "";
				try {
					log = git(["log", "--all", "--format=%H", "--", candidate], repo);
				} catch {
					continue;
				}
				for (const commit of log.split("\n").filter(Boolean)) {
					let content: Buffer;
					try {
						content = execFileSync(
							"git",
							["-C", repo ?? ".", "show", `${commit}:${candidate}`],
							{
								maxBuffer: 64 * 1024 * 1024,
							},
						);
					} catch {
						continue;
					}
					const hex = sha256Hex(content);
					if (!versions.has(hex)) versions.set(hex, commit.slice(0, 12));
				}
			}
		}
		if (versions.size > 0) {
			result[runtimePath] = Object.fromEntries(
				[...versions.entries()].sort(([a], [b]) => a.localeCompare(b)),
			);
		}
	}
	return Object.fromEntries(
		Object.entries(result).sort(([a], [b]) => a.localeCompare(b)),
	);
}

/**
 * Regeneration only ever adds: hashes already in the file survive even when
 * their commits are no longer reachable from any ref, because old projects
 * still carry those exact bytes. Existing entries keep their first-seen
 * provenance.
 */
export function mergePreservedHashes(
	generated: Record<string, Record<string, string>>,
	existing: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
	const merged: Record<string, Record<string, string>> = {};
	for (const [path, hashes] of Object.entries(generated)) {
		merged[path] = { ...hashes };
	}
	for (const [path, hashes] of Object.entries(existing)) {
		const target = merged[path] ?? {};
		merged[path] = target;
		for (const [hex, commit] of Object.entries(hashes)) {
			target[hex] = commit;
		}
	}
	return Object.fromEntries(
		Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)),
	);
}

export function serializeKnownTemplateHashes(
	data: Record<string, Record<string, string>>,
): string {
	return `${JSON.stringify({ version: 1, paths: data }, null, "\t")}\n`;
}

if (import.meta.main) {
	const check = process.argv.includes("--check");
	const data = collectKnownTemplateHashes(extraHistoryRepos());
	const values = collectKnownManagedValues(extraHistoryRepos());
	if (check) {
		const current = JSON.parse(readFileSync(OUT_PATH, "utf8")) as {
			paths: Record<string, Record<string, string>>;
		};
		const missing: string[] = [];
		for (const [path, hashes] of Object.entries(data)) {
			for (const hex of Object.keys(hashes)) {
				if (!current.paths[path]?.[hex])
					missing.push(`${path}:${hex.slice(0, 12)}`);
			}
		}
		if (missing.length > 0) {
			console.error(
				`known-template-hashes.json is missing ${missing.length} hash(es) from current history (first: ${missing[0]}); regenerate with bun run cli/dev/generate-known-template-hashes.ts`,
			);
			process.exit(1);
		}
		const currentValues = JSON.parse(readFileSync(VALUES_OUT_PATH, "utf8")) as {
			paths: Record<string, Record<string, string[]>>;
		};
		const missingValues: string[] = [];
		for (const [path, perKey] of Object.entries(values)) {
			for (const [key, hashes] of Object.entries(perKey)) {
				for (const hex of hashes) {
					if (!(currentValues.paths[path]?.[key] ?? []).includes(hex)) {
						missingValues.push(`${path}:${key}`);
						break;
					}
				}
			}
		}
		if (missingValues.length > 0) {
			console.error(
				`known-legacy-managed-values.json is missing ${missingValues.length} key value(s) from current history (first: ${missingValues[0]}); regenerate with bun run cli/dev/generate-known-template-hashes.ts`,
			);
			process.exit(1);
		}
		console.log(
			"known-template-hashes.json and known-legacy-managed-values.json are complete for current history",
		);
	} else {
		let existing: Record<string, Record<string, string>> = {};
		try {
			existing = (
				JSON.parse(readFileSync(OUT_PATH, "utf8")) as {
					paths: Record<string, Record<string, string>>;
				}
			).paths;
		} catch {
			existing = {};
		}
		const preserved = mergePreservedHashes(data, existing);
		const serialized = serializeKnownTemplateHashes(preserved);
		writeFileSync(OUT_PATH, serialized);
		let existingValues: Record<string, Record<string, string[]>> = {};
		try {
			existingValues = (
				JSON.parse(readFileSync(VALUES_OUT_PATH, "utf8")) as {
					paths: Record<string, Record<string, string[]>>;
				}
			).paths;
		} catch {
			existingValues = {};
		}
		const preservedValues = mergePreservedValues(values, existingValues);
		writeFileSync(
			VALUES_OUT_PATH,
			`${JSON.stringify({ version: 1, paths: preservedValues }, null, "\t")}\n`,
		);
		const bytes = Buffer.byteLength(serialized);
		const entries = Object.values(data).reduce(
			(sum, hashes) => sum + Object.keys(hashes).length,
			0,
		);
		console.log(
			`wrote ${OUT_PATH}: ${Object.keys(data).length} paths, ${entries} hashes, ${bytes} bytes`,
		);
	}
}
