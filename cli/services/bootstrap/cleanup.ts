import { createHash } from "node:crypto";
import {
	type Dirent,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	isTemplatePathMatch,
	manifestTemplatePatterns,
	normalizeManifestPath,
} from "../template/manifest-paths";

export type BootstrapCleanupCandidate = {
	path: string;
	reason: string;
	archivePath: string;
};

type BootstrapCleanupPlan = {
	candidates: BootstrapCleanupCandidate[];
};

const LEGACY_ROOTS = [".agents/scripts", ".agents/runtime"] as const;
const LEGACY_EXACT_FILES = [".agents/agents", ".agents/agents-mcp"] as const;
const LEGACY_FILE_NAMES = [
	"uv.lock",
	"pyproject.toml",
	".python-version",
] as const;

type Manifest = {
	managed_hashes?: unknown;
	ownership?: unknown;
};

type CleanupOwnership = {
	hashes: Record<string, unknown>;
	ownership: unknown;
};

function hashFile(path: string): string | null {
	try {
		const stats = lstatSync(path);
		if (!stats.isFile() || stats.isSymbolicLink()) return null;
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return null;
	}
}

function readCleanupOwnership(root: string): CleanupOwnership {
	const manifestPath = join(root, ".agents", "manifest.json");
	try {
		const stats = lstatSync(manifestPath);
		if (!stats.isFile() || stats.isSymbolicLink()) {
			return { hashes: {}, ownership: {} };
		}
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
		const hashes = manifest.managed_hashes;
		return {
			hashes:
				hashes && typeof hashes === "object" && !Array.isArray(hashes)
					? Object.fromEntries(Object.entries(hashes))
					: {},
			ownership: manifest.ownership,
		};
	} catch {
		return { hashes: {}, ownership: {} };
	}
}

function hasBlockingOwnership(path: string, ownership: unknown): boolean {
	if (
		ownership === null ||
		typeof ownership !== "object" ||
		Array.isArray(ownership)
	) {
		return false;
	}
	const normalizedPath = normalizeManifestPath(path);
	for (const [owner, rawPaths] of Object.entries(ownership)) {
		if (
			owner !== "project-owned" &&
			owner !== "ignored" &&
			owner !== "conflict"
		) {
			continue;
		}
		if (!Array.isArray(rawPaths)) continue;
		for (const rawPath of rawPaths) {
			if (typeof rawPath !== "string") continue;
			const normalizedOwnerPath = normalizeManifestPath(rawPath).replace(
				/\/+$/,
				"",
			);
			if (
				manifestTemplatePatterns(normalizedOwnerPath).some((pattern) =>
					isTemplatePathMatch(pattern.replace(/\/+$/, ""), normalizedPath),
				)
			) {
				return true;
			}
		}
	}
	return false;
}

function isManagedFile(
	path: string,
	root: string,
	hashes: Record<string, unknown>,
	ownership: unknown,
): boolean {
	const relative = path.slice(root.length + 1).replaceAll("\\", "/");
	const applicable = Object.entries(hashes).filter(([key]) =>
		manifestTemplatePatterns(key).includes(relative),
	);
	const expected = applicable[0]?.[1];
	return (
		!hasBlockingOwnership(relative, ownership) &&
		typeof expected === "string" &&
		applicable.every(([, value]) => value === expected) &&
		expected === hashFile(path)
	);
}

function isLegacyPath(relative: string): boolean {
	if (LEGACY_ROOTS.includes(relative as (typeof LEGACY_ROOTS)[number]))
		return true;
	if (
		LEGACY_EXACT_FILES.includes(relative as (typeof LEGACY_EXACT_FILES)[number])
	)
		return true;
	if (!relative.startsWith(".agents/legacy/")) return false;
	const parts = relative.split("/");
	const base = parts.at(-1) ?? "";
	return (
		LEGACY_FILE_NAMES.includes(base as (typeof LEGACY_FILE_NAMES)[number]) ||
		base === ".venv" ||
		(base === "__pycache__" && parts.includes(".venv"))
	);
}

function cleanupReason(path: string): string {
	if (path === ".agents/agents" || path === ".agents/agents-mcp") {
		return "legacy-python-wrapper";
	}
	if (path === ".agents/scripts") return "legacy-script-root";
	if (path === ".agents/runtime") return "legacy-runtime-root";
	if (path.endsWith("/.venv")) return "legacy-venv";
	if (path.endsWith("/__pycache__")) return "legacy-pycache";
	return "legacy-python-metadata";
}

function directoryIsFullyManaged(
	path: string,
	relativePath: string,
	root: string,
	hashes: Record<string, unknown>,
	ownership: unknown,
): boolean {
	if (hasBlockingOwnership(relativePath, ownership)) return false;
	let foundFile = false;
	const walk = (current: string, relative: string): boolean => {
		let entries: Dirent[];
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return false;
		}
		for (const entry of entries) {
			const child = join(current, entry.name);
			const childRelative = `${relative}/${entry.name}`;
			if (entry.isDirectory()) {
				if (
					hasBlockingOwnership(childRelative, ownership) ||
					!walk(child, childRelative)
				)
					return false;
				continue;
			}
			if (!entry.isFile() || !isManagedFile(child, root, hashes, ownership))
				return false;
			foundFile = true;
		}
		return true;
	};
	const verified = walk(path, relativePath);
	return verified && foundFile;
}

function collectLegacyCandidates(
	root: string,
	hashes: Record<string, unknown>,
	ownership: unknown,
): string[] {
	const agentsRoot = join(root, ".agents");
	if (!existsSync(agentsRoot)) return [];

	const candidates = new Set<string>();
	const walk = (current: string, relative: string): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			const nextRelative = `${relative}/${entry.name}`;
			const nextAbsolute = join(current, entry.name);
			if (entry.isDirectory()) {
				if (
					isLegacyPath(nextRelative) &&
					directoryIsFullyManaged(
						nextAbsolute,
						nextRelative,
						root,
						hashes,
						ownership,
					)
				) {
					candidates.add(nextRelative);
					continue;
				}
				walk(nextAbsolute, nextRelative);
				continue;
			}
			if (
				isLegacyPath(nextRelative) &&
				isManagedFile(nextAbsolute, root, hashes, ownership)
			) {
				candidates.add(nextRelative);
			}
		}
	};

	walk(agentsRoot, ".agents");
	return [...candidates].sort();
}

function nextArchiveRoot(targetRoot: string): string {
	const now = new Date();
	const stamp = [
		now.getFullYear(),
		String(now.getMonth() + 1).padStart(2, "0"),
		String(now.getDate()).padStart(2, "0"),
	].join("");
	const time = [
		String(now.getHours()).padStart(2, "0"),
		String(now.getMinutes()).padStart(2, "0"),
		String(now.getSeconds()).padStart(2, "0"),
	].join("");
	const base = `.afol/data/migrations/${stamp}_${time}_bootstrap-obsolete`;
	let candidate = base;
	let suffix = 1;
	while (existsSync(join(targetRoot, candidate))) {
		suffix += 1;
		candidate = `${base}-${suffix}`;
	}
	return candidate;
}

export function planBootstrapCleanup(targetRoot: string): BootstrapCleanupPlan {
	const manifest = readCleanupOwnership(targetRoot);
	const paths = collectLegacyCandidates(
		targetRoot,
		manifest.hashes,
		manifest.ownership,
	);
	if (paths.length === 0) return { candidates: [] };
	const archiveRoot = nextArchiveRoot(targetRoot);
	return {
		candidates: paths.map((path) => ({
			path,
			reason: cleanupReason(path),
			archivePath: `${archiveRoot}/${path}`,
		})),
	};
}
