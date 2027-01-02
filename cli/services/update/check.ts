import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createPatch } from "diff";
import { DEFAULT_TEMPLATE_FILES } from "../../generated/template";
import {
	ADAPTER_DEFINITIONS,
	ADAPTER_IDS,
	isAdapterPath,
	readAdapterConfigState,
} from "../adapter/antigravity";
import {
	type BootstrapManifestEntry,
	type ManagedOwnership,
	planBootstrapOperations,
	planCompletionLockGitignoreOperation,
} from "../bootstrap/planner";
import { resolveProjectWritePath } from "../project/root";
import {
	isTemplatePathMatch,
	manifestTemplatePatterns,
	resolveManifestTemplatePath,
} from "../template/manifest-paths";
import type { TemplateFileMap } from "../template/payload";

type RawManifest = Record<string, unknown>;

type UpdateMode = "check" | "preview" | "apply";

type UpdateFilePath = string;

const SPECIAL_UPDATE_TARGETS = new Set<UpdateFilePath>([
	".agents/lock.json",
	".agents/manifest.json",
]);

const UPDATE_TARGETS: UpdateFilePath[] = Object.keys(
	DEFAULT_TEMPLATE_FILES,
).sort();

const REMOVED_TEMPLATE_PATHS: readonly UpdateFilePath[] = [
	".agents/skills/agentic-folder-sys",
	".agents/source/universal-skills/skills/agentic-folder-sys",
	".afol/adm/source/universal-skills/skills/agentic-folder-sys",
];

const MANAGED_OWNERSHIP: ReadonlyArray<ManagedOwnership> = [
	"managed",
	"project-owned",
	"generated",
	"ignored",
	"conflict",
];

export type OwnershipCounts = Record<ManagedOwnership, number>;

export type UpdateFilePreview = {
	path: string;
	owner: ManagedOwnership;
	reason: string;
	diff: string;
};

type UpdateOperationBase = {
	path: UpdateFilePath;
	owner: ManagedOwnership;
	reason: string;
};

type UpdateDiffOperation = UpdateOperationBase & {
	diff: string;
};

export type UpdateOperation =
	| (UpdateOperationBase & {
			kind: "skip-identical";
	  })
	| (UpdateOperationBase & {
			kind: "preserve-project-owned";
	  })
	| (UpdateDiffOperation & {
			kind: "conflict";
			keyConflicts?: ManagedJsonKeyConflict[];
	  })
	| (UpdateDiffOperation & {
			kind: "create";
			nextContent: string;
	  })
	| (UpdateDiffOperation & {
			kind: "update-managed";
			nextContent: string;
	  })
	| (UpdateDiffOperation & {
			kind: "remove-stale";
	  });

export type UpdateCheckResult = {
	hasSource: boolean;
	currentRevision: string;
	sourceRevision: string;
	upToDate: boolean;
	changes: string[];
	ownershipSource: OwnershipCounts;
	ownershipCurrent: OwnershipCounts;
	filePreviews: UpdateFilePreview[];
	operations: UpdateOperation[];
};

function zeroOwnershipCounts(): OwnershipCounts {
	return {
		managed: 0,
		"project-owned": 0,
		generated: 0,
		ignored: 0,
		conflict: 0,
	};
}

function readText(path: string): string {
	return existsSync(path)
		? readFileSync(path, "utf8").replaceAll("\r\n", "\n")
		: "";
}

function planCompletionLockGitignore(projectRoot: string): UpdateOperation {
	const resolved = resolveProjectWritePath(projectRoot, ".gitignore");
	if (!resolved.ok) {
		return toUpdateGitignoreOperation(
			planCompletionLockGitignoreOperation({
				state: "unsafe",
				reason: "project-owned-gitignore-unsafe-path",
			}),
		);
	}
	try {
		const stats = lstatSync(resolved.value.path);
		return toUpdateGitignoreOperation(
			planCompletionLockGitignoreOperation(
				stats.isFile()
					? {
							state: "regular",
							content: readFileSync(resolved.value.path, "utf8"),
						}
					: {
							state: "unsafe",
							reason: stats.isSymbolicLink()
								? "project-owned-gitignore-symlink"
								: "project-owned-gitignore-non-regular",
						},
			),
		);
	} catch (error) {
		return toUpdateGitignoreOperation(
			planCompletionLockGitignoreOperation(
				(error as { code?: string }).code === "ENOENT"
					? { state: "absent" }
					: { state: "unsafe", reason: "project-owned-gitignore-unreadable" },
			),
		);
	}
}

function toUpdateGitignoreOperation(
	operation: ReturnType<typeof planCompletionLockGitignoreOperation>,
): UpdateOperation {
	if (operation.kind === "update-managed") {
		return {
			...operation,
			kind: "update-managed",
			nextContent: operation.nextContent ?? "",
			diff: operation.diffPreview ?? "",
		};
	}
	if (operation.kind === "conflict") {
		return {
			...operation,
			kind: "conflict",
			diff: operation.diffPreview ?? "",
		};
	}
	return {
		kind: "skip-identical",
		path: operation.path,
		owner: operation.owner,
		reason: operation.reason,
	};
}

function readJsonText(content: string): RawManifest | null {
	if (content.length === 0) {
		return null;
	}
	try {
		const parsed = JSON.parse(content);
		if (
			parsed !== null &&
			typeof parsed === "object" &&
			!Array.isArray(parsed)
		) {
			return parsed as RawManifest;
		}
	} catch {
		return null;
	}
	return null;
}

function readEmbeddedTemplateText(path: UpdateFilePath): string {
	const entry = DEFAULT_TEMPLATE_FILES[path];
	return entry
		? Buffer.from(entry.contentBase64, "base64").toString("utf8")
		: "";
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function isManagedOwnership(value: unknown): value is ManagedOwnership {
	return (
		typeof value === "string" &&
		(MANAGED_OWNERSHIP as readonly string[]).includes(value)
	);
}

function collectOwnershipFromManifest(
	manifest: RawManifest | null,
): OwnershipCounts {
	const counts = zeroOwnershipCounts();
	const counted = new Set<string>();
	const ownership = manifest?.ownership;
	if (ownership && typeof ownership === "object" && !Array.isArray(ownership)) {
		for (const [rawOwner, rawPaths] of Object.entries(ownership)) {
			if (!isManagedOwnership(rawOwner) || !Array.isArray(rawPaths)) {
				continue;
			}
			for (const rawPath of rawPaths) {
				if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
					continue;
				}
				const key = `${rawOwner}:${rawPath}`;
				if (!counted.has(key)) {
					counted.add(key);
					counts[rawOwner] += 1;
				}
			}
		}
	}

	const managedHashes = manifest?.managed_hashes;
	if (
		managedHashes &&
		typeof managedHashes === "object" &&
		!Array.isArray(managedHashes)
	) {
		for (const rawPath of Object.keys(managedHashes)) {
			if (rawPath.trim().length === 0) {
				continue;
			}
			const key = `managed:${rawPath}`;
			if (!counted.has(key)) {
				counted.add(key);
				counts.managed += 1;
			}
		}
	}
	return counts;
}

function collectCurrentManifestEntries(
	currentManifest: RawManifest | null,
	currentLock: RawManifest | null,
	targetPaths: UpdateFilePath[],
	sourceManifest: RawManifest | null = null,
): Record<string, BootstrapManifestEntry> {
	const manifest: Record<string, BootstrapManifestEntry> = {};
	const templatePathSet = new Set(targetPaths);

	const assignManagedHashes = (raw: RawManifest | null): void => {
		const managedHashes = raw?.managed_hashes;
		if (
			!managedHashes ||
			typeof managedHashes !== "object" ||
			Array.isArray(managedHashes)
		) {
			return;
		}
		for (const [path, hash] of Object.entries(managedHashes)) {
			if (typeof hash !== "string" || hash.trim().length === 0) {
				continue;
			}
			const resolvedPath = resolveManifestTemplatePath(path, templatePathSet);
			if (!resolvedPath) {
				continue;
			}
			manifest[resolvedPath] = {
				owner: manifest[resolvedPath]?.owner ?? "managed",
				hash,
				managedHash: hash,
			};
		}
	};

	assignManagedHashes(currentManifest);
	assignManagedHashes(currentLock);

	const ownership = currentManifest?.ownership;
	const sourceGenerated =
		sourceManifest?.ownership &&
		typeof sourceManifest.ownership === "object" &&
		!Array.isArray(sourceManifest.ownership)
			? (sourceManifest.ownership as Record<string, unknown>).generated
			: null;
	if (!ownership || typeof ownership !== "object" || Array.isArray(ownership)) {
		if (!Array.isArray(sourceGenerated)) {
			return manifest;
		}
	}
	// Paths the incoming template declares generated are generated even when
	// the old project manifest does not list them yet: AFOL rewrites them on
	// every upgrade, so owner text there must hit the generated conflict (move
	// aside or delete), never a keep-resolution whose mark the next upgrade
	// would refuse.
	const effectiveOwnership: Record<string, unknown> = {
		...(ownership && typeof ownership === "object" && !Array.isArray(ownership)
			? (ownership as Record<string, unknown>)
			: {}),
	};
	if (Array.isArray(sourceGenerated)) {
		const currentGenerated = effectiveOwnership.generated;
		const merged = [
			...(Array.isArray(currentGenerated) ? currentGenerated : []),
			...sourceGenerated,
		];
		effectiveOwnership.generated = [...new Set(merged)];
	}

	const ownershipMatches = (ownerName: string): Record<string, true> => {
		const matched: Record<string, true> = {};
		const rawPaths = effectiveOwnership[ownerName];
		if (!Array.isArray(rawPaths)) return matched;
		for (const rawPath of rawPaths) {
			if (typeof rawPath !== "string") continue;
			const patterns = manifestTemplatePatterns(rawPath);
			for (const templatePath of targetPaths) {
				if (
					patterns.some((pattern) => isTemplatePathMatch(pattern, templatePath))
				) {
					matched[templatePath] = true;
				}
			}
		}
		return matched;
	};
	const generatedMatched = ownershipMatches("generated");
	const projectOwnedMatched = ownershipMatches("project-owned");

	for (const [ownerName, rawPaths] of Object.entries(effectiveOwnership)) {
		if (!isManagedOwnership(ownerName) || !Array.isArray(rawPaths)) {
			continue;
		}
		for (const rawPath of rawPaths) {
			if (typeof rawPath !== "string") {
				continue;
			}
			const patterns = manifestTemplatePatterns(rawPath);
			for (const templatePath of targetPaths) {
				if (
					!patterns.some((pattern) =>
						isTemplatePathMatch(pattern, templatePath),
					)
				) {
					continue;
				}
				if (manifest[templatePath]?.hash && ownerName === "managed") {
					continue;
				}
				// Exactness is the best match for this owner, not the last one
				// scanned: when both an exact entry and a folder entry cover the
				// same path, the exact entry is the owner's own decision and
				// wins regardless of array order (a folder entry must not shadow
				// it, or exact-marked deletions would come back).
				const exactOwnership =
					patterns.includes(templatePath) ||
					(manifest[templatePath]?.owner === ownerName &&
						manifest[templatePath]?.exactOwnership === true);
				// Keep any managed_hashes registration on the entry regardless
				// of the ownership outcome: it is AFOL's record of the bytes it
				// wrote itself, and the planner uses it to tell untouched
				// machinery (safe to update) apart from owner text.
				manifest[templatePath] = {
					...manifest[templatePath],
					owner: ownerName,
					exactOwnership,
				};
			}
		}
	}

	for (const templatePath of targetPaths) {
		if (generatedMatched[templatePath] && projectOwnedMatched[templatePath]) {
			// Generated paths are rebuilt by AFOL and can never be kept; the
			// mark is refused as a conflict instead of accepted and overwritten.
			manifest[templatePath] = { owner: "conflict" };
		}
	}

	return manifest;
}

function safeEqual(valueA: unknown, valueB: unknown): boolean {
	return JSON.stringify(valueA) === JSON.stringify(valueB);
}

function isObject(value: unknown): value is RawManifest {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function revisionOf(lock: RawManifest | null): string {
	return typeof lock?.revision === "string" ? lock.revision : "unknown";
}

function commandsOf(manifest: RawManifest | null): string[] {
	const raw = manifest?.commands;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return [];
	}
	return Object.keys(raw).sort();
}

function hasUnsafeLockEdits(sourceText: string, currentText: string): boolean {
	const source = (() => {
		try {
			return JSON.parse(sourceText) as RawManifest;
		} catch {
			return null;
		}
	})();
	const current = (() => {
		try {
			return JSON.parse(currentText) as RawManifest;
		} catch {
			return null;
		}
	})();
	if (
		!source ||
		!current ||
		typeof source !== "object" ||
		typeof current !== "object" ||
		Array.isArray(source) ||
		Array.isArray(current)
	) {
		return true;
	}

	const allowedMutable = new Set(["project", "revision", "managed_hashes"]);
	for (const [key, currentValue] of Object.entries(current)) {
		if (allowedMutable.has(key)) {
			continue;
		}
		if (!(key in source)) {
			return true;
		}
		if (!safeEqual(currentValue, source[key])) {
			return true;
		}
	}
	return false;
}

function hasEquivalentLockRevision(
	sourceText: string,
	currentText: string,
): boolean {
	const source = readJsonText(sourceText);
	const current = readJsonText(currentText);
	if (
		!source ||
		!current ||
		typeof source.revision !== "string" ||
		source.revision.length === 0 ||
		source.revision === "unknown" ||
		source.revision !== current.revision
	) {
		return false;
	}
	if (!isObject(source.managed_hashes) || !isObject(current.managed_hashes)) {
		return false;
	}

	const sourceKeys = Object.keys(source).sort();
	const currentKeys = Object.keys(current).sort();
	if (!isDeepStrictEqual(sourceKeys, currentKeys)) {
		return false;
	}
	const mutableFields = new Set(["project", "revision", "managed_hashes"]);
	const templateFields = (lock: RawManifest): RawManifest =>
		Object.fromEntries(
			Object.entries(lock).filter(([key]) => !mutableFields.has(key)),
		);
	const sourceHashes = source.managed_hashes;
	const currentHashes = current.managed_hashes;
	const sourceHashesMatch = Object.entries(sourceHashes).every(([path, hash]) =>
		isDeepStrictEqual(currentHashes[path], hash),
	);
	return (
		sourceHashesMatch &&
		isDeepStrictEqual(templateFields(source), templateFields(current))
	);
}

function hasUnsafeManifestEdits(
	sourceText: string,
	currentText: string,
): boolean {
	const source = (() => {
		try {
			return JSON.parse(sourceText) as RawManifest;
		} catch {
			return null;
		}
	})();
	const current = (() => {
		try {
			return JSON.parse(currentText) as RawManifest;
		} catch {
			return null;
		}
	})();
	if (
		!source ||
		!current ||
		typeof source !== "object" ||
		typeof current !== "object" ||
		Array.isArray(source) ||
		Array.isArray(current)
	) {
		return true;
	}

	const sourceCommands = source.commands;
	const currentCommands = current.commands;
	if (sourceCommands === undefined && currentCommands === undefined) {
		return false;
	}
	if (
		!sourceCommands ||
		!currentCommands ||
		typeof sourceCommands !== "object" ||
		typeof currentCommands !== "object" ||
		Array.isArray(sourceCommands) ||
		Array.isArray(currentCommands)
	) {
		return true;
	}

	for (const [key, currentValue] of Object.entries(current)) {
		if (!(key in source)) {
			return true;
		}
		if (key === "managed_hashes") {
			continue;
		}
		if (key === "ownership") {
			const sourceOwnership = source[key];
			if (!isObject(sourceOwnership) || !isObject(currentValue)) {
				return true;
			}
			for (const [owner, currentPaths] of Object.entries(currentValue)) {
				const sourcePaths = sourceOwnership[owner];
				if (
					!Array.isArray(sourcePaths) ||
					!Array.isArray(currentPaths) ||
					!currentPaths.every((path) => typeof path === "string") ||
					!sourcePaths.every(
						(path) => typeof path === "string" && currentPaths.includes(path),
					)
				) {
					return true;
				}
			}
			continue;
		}
		if (key === "commands") {
			if (!isObject(currentValue)) {
				return true;
			}
			for (const [commandName, commandValue] of Object.entries(
				currentCommands,
			)) {
				if (!(commandName in sourceCommands)) {
					return true;
				}
				const sourceCommandValue = (sourceCommands as RawManifest)[commandName];
				if (!safeEqual(commandValue, sourceCommandValue)) {
					return true;
				}
			}
			continue;
		}
		if (!safeEqual(currentValue, source[key])) {
			return true;
		}
	}

	return false;
}

/**
 * Top-level keys AFOL owns in `.agents/manifest.json`: they always receive
 * the incoming template value. `ownership` and `managed_hashes` are not in
 * this list because they merge entry by entry instead of replacing.
 */
export const AFOL_OWNED_MANIFEST_KEYS: readonly string[] = [
	"version",
	"kernel",
	"commands",
	"command_stability",
	"allowed_payload",
	"optional",
	"managed_hashes",
];

/**
 * Top-level keys AFOL owns in `.agents/lock.json`. `revision` is not in this
 * list: it changes with every upgrade by definition, so it merges silently.
 * `project` is the project's own identity and is never AFOL-owned.
 */
export const AFOL_OWNED_LOCK_KEYS: readonly string[] = [
	"schema_version",
	"locked",
];

import knownLegacyValuesJson from "./known-legacy-managed-values.json";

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

function canonicalValueHash(value: unknown): string {
	return createHash("sha256")
		.update(canonicalJson(value), "utf8")
		.digest("hex");
}

const KNOWN_LEGACY_MANAGED_VALUES = (
	knownLegacyValuesJson as {
		paths: Record<string, Record<string, string[]>>;
	}
).paths;

/**
 * True when the value appears in some historical template version of the
 * file: pure version drift, never owner text. Owner-invented values are not
 * in the list, because the generator only ever records template contents.
 */
export function isKnownLegacyManagedValue(
	path: ".agents/manifest.json" | ".agents/lock.json",
	key: string,
	value: unknown,
): boolean {
	const hashes = KNOWN_LEGACY_MANAGED_VALUES[path]?.[key];
	if (!hashes) {
		return false;
	}
	return hashes.includes(canonicalValueHash(value));
}

export type ManagedJsonKeyConflict = {
	key: string;
	ownerValue: unknown;
	newValue: unknown;
};

export type ManagedJsonMerge = {
	merged: string;
	keyConflicts: ManagedJsonKeyConflict[];
	invalidJson: boolean;
};

function readJsonObject(text: string): RawManifest | null {
	try {
		const value = JSON.parse(text) as unknown;
		if (value === null || typeof value !== "object" || Array.isArray(value)) {
			return null;
		}
		return value as RawManifest;
	} catch {
		return null;
	}
}

function deepCopy<T>(value: T): T {
	return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/**
 * Key-by-key merge of `.agents/manifest.json` or `.agents/lock.json`. Every
 * owner key survives exactly as it is; only AFOL-owned keys receive the new
 * template value, and an owner-invented value for one of those keys is
 * reported as one conflict per key — never the whole file.
 */
export function mergeManagedJson(
	path: ".agents/manifest.json" | ".agents/lock.json",
	currentText: string,
	sourceText: string,
): ManagedJsonMerge {
	const source = readJsonObject(sourceText);
	const current = readJsonObject(currentText);
	if (!current) {
		return { merged: sourceText, keyConflicts: [], invalidJson: true };
	}
	if (!source) {
		return { merged: sourceText, keyConflicts: [], invalidJson: false };
	}
	const merged: RawManifest = deepCopy(current);
	const keyConflicts: ManagedJsonKeyConflict[] = [];
	const ownedKeys =
		path === ".agents/manifest.json"
			? AFOL_OWNED_MANIFEST_KEYS
			: AFOL_OWNED_LOCK_KEYS;

	for (const key of Object.keys(source)) {
		if (key === "ownership" && path === ".agents/manifest.json") {
			// Union per owner type: template entries plus the owner's entries.
			const sourceOwnership = isObject(source[key])
				? (source[key] as RawManifest)
				: {};
			const currentOwnership = isObject(merged[key])
				? (merged[key] as RawManifest)
				: {};
			const out: RawManifest = { ...currentOwnership };
			for (const [ownerType, sourceEntries] of Object.entries(
				sourceOwnership,
			)) {
				const currentEntries = Array.isArray(out[ownerType])
					? (out[ownerType] as unknown[])
					: [];
				const additions = Array.isArray(sourceEntries)
					? sourceEntries.filter((entry) => !currentEntries.includes(entry))
					: [];
				out[ownerType] = [...currentEntries, ...additions];
			}
			merged[key] = out;
			continue;
		}
		if (key === "managed_hashes") {
			// AFOL's own bookkeeping merges per entry; the incoming template wins
			// entries it knows and the owner's extra entries survive.
			const sourceHashes = isObject(source[key])
				? (source[key] as RawManifest)
				: {};
			const currentHashes = isObject(merged[key])
				? (merged[key] as RawManifest)
				: {};
			merged[key] = { ...currentHashes, ...sourceHashes };
			continue;
		}
		if (key === "project" && path === ".agents/lock.json") {
			continue;
		}
		if (key === "revision" && path === ".agents/lock.json") {
			merged[key] = deepCopy(source[key]);
			continue;
		}
		const isOwned = ownedKeys.includes(key) || !(key in current);
		if (!isOwned) {
			continue;
		}
		if (
			key in current &&
			!isDeepStrictEqual(current[key], source[key]) &&
			ownedKeys.includes(key) &&
			!isKnownLegacyManagedValue(path, key, current[key])
		) {
			keyConflicts.push({
				key,
				ownerValue: deepCopy(current[key]),
				newValue: deepCopy(source[key]),
			});
		}
		merged[key] = deepCopy(source[key]);
	}
	return {
		merged: `${JSON.stringify(merged, null, 2)}\n`,
		keyConflicts,
		invalidJson: false,
	};
}

export function safeManagedContent(
	path: UpdateFilePath,
	currentText: string,
	sourceText: string,
): string {
	if (path === ".agents/manifest.json") {
		let source: RawManifest | null = null;
		let current: RawManifest | null = null;
		try {
			source = JSON.parse(sourceText) as RawManifest;
		} catch {
			return sourceText;
		}
		try {
			current = JSON.parse(currentText) as RawManifest;
		} catch {
			return sourceText;
		}
		if (
			!source ||
			typeof source !== "object" ||
			Array.isArray(source) ||
			!current ||
			typeof current !== "object" ||
			Array.isArray(current)
		) {
			return sourceText;
		}
		// Carry over the owner's project-owned additions that name template
		// paths; nothing else from the old manifest survives the write.
		const templatePaths = new Set(Object.keys(DEFAULT_TEMPLATE_FILES));
		const sourceOwnership = isObject(source.ownership) ? source.ownership : {};
		const currentOwnership = isObject(current.ownership)
			? current.ownership
			: {};
		const sourceOwned = Array.isArray(sourceOwnership["project-owned"])
			? (sourceOwnership["project-owned"] as unknown[])
			: [];
		const currentOwned = Array.isArray(currentOwnership["project-owned"])
			? (currentOwnership["project-owned"] as unknown[])
			: [];
		const carried = currentOwned.filter(
			(entry): entry is string =>
				typeof entry === "string" &&
				!sourceOwned.includes(entry) &&
				manifestTemplatePatterns(entry).some((pattern) =>
					[...templatePaths].some((templatePath) =>
						isTemplatePathMatch(pattern, templatePath),
					),
				),
		);
		if (carried.length > 0) {
			if (!isObject(source.ownership)) source.ownership = {};
			const ownershipOut = source.ownership as Record<string, unknown>;
			const base = Array.isArray(ownershipOut["project-owned"])
				? (ownershipOut["project-owned"] as unknown[])
				: [];
			ownershipOut["project-owned"] = [...base, ...carried];
		}
		return `${JSON.stringify(source, null, 2)}
`;
	}
	if (path === ".agents/lock.json") {
		let source: RawManifest | null = null;
		let current: RawManifest | null = null;
		try {
			source = JSON.parse(sourceText) as RawManifest;
		} catch {
			return sourceText;
		}
		try {
			current = JSON.parse(currentText) as RawManifest;
		} catch {
			return sourceText;
		}
		if (
			!source ||
			typeof source !== "object" ||
			Array.isArray(source) ||
			!current ||
			typeof current !== "object" ||
			Array.isArray(current)
		) {
			return sourceText;
		}
		if (typeof current.project === "string") {
			source.project = current.project;
		}
		if (isObject(current.managed_hashes)) {
			source.managed_hashes = isObject(source.managed_hashes)
				? { ...current.managed_hashes, ...source.managed_hashes }
				: current.managed_hashes;
		}
		return `${JSON.stringify(source, null, 2)}\n`;
	}
	return sourceText;
}

function buildPatch(path: string, before: string, after: string): string {
	return createPatch(path, before, after, "current", "template");
}

function makeSummaryChanges(
	currentManifest: RawManifest | null,
	sourceManifest: RawManifest | null,
	currentLock: RawManifest | null,
	sourceLock: RawManifest | null,
	operations: UpdateOperation[],
): string[] {
	const changes: string[] = [];
	const currentRevision = revisionOf(currentLock);
	const sourceRevision = revisionOf(sourceLock);
	const currentCommands = commandsOf(currentManifest);
	const sourceCommands = commandsOf(sourceManifest);
	if (!currentRevision || currentRevision === "unknown") {
		if (typeof sourceRevision === "string" && sourceRevision !== "unknown") {
			changes.push(`create .agents/lock.json`);
		}
	} else if (currentRevision !== sourceRevision) {
		changes.push(`revision ${currentRevision} -> ${sourceRevision}`);
	}
	if (currentManifest === null && sourceManifest !== null) {
		changes.push("create .agents/manifest.json");
	}
	changes.push(...diffManifestCommands(currentCommands, sourceCommands));
	for (const operation of operations) {
		if (
			operation.kind === "skip-identical" ||
			SPECIAL_UPDATE_TARGETS.has(operation.path)
		) {
			continue;
		}
		if (operation.kind === "create") {
			changes.push(`create ${operation.path}`);
			continue;
		}
		if (operation.kind === "update-managed") {
			changes.push(`update ${operation.path}`);
			continue;
		}
		if (operation.kind === "remove-stale") {
			changes.push(`remove ${operation.path}`);
			continue;
		}
		if (operation.kind === "preserve-project-owned") {
			changes.push(`preserve ${operation.path}`);
			continue;
		}
		if (operation.kind === "conflict") {
			changes.push(`conflict ${operation.path}`);
		}
	}
	return changes;
}

function diffManifestCommands(current: string[], source: string[]): string[] {
	const currentSet = new Set(current);
	const sourceSet = new Set(source);
	const changes: string[] = [];
	for (const command of source) {
		if (!currentSet.has(command)) {
			changes.push(`add command ${command}`);
		}
	}
	for (const command of current) {
		if (!sourceSet.has(command)) {
			changes.push(`remove command ${command}`);
		}
	}
	return changes;
}

function buildFilePreviews(operations: UpdateOperation[]): UpdateFilePreview[] {
	return operations
		.filter(
			(operation): operation is Extract<UpdateOperation, { diff: string }> =>
				"diff" in operation,
		)
		.map((operation) => ({
			path: operation.path,
			owner: operation.owner,
			reason: operation.reason,
			diff: operation.diff,
		}));
}

function planUpdateOperations(
	currentManifest: RawManifest | null,
	currentLock: RawManifest | null,
	sourceLockContent: string,
	sourceManifestContent: string,
	currentFiles: Record<string, string>,
	updateTargets: UpdateFilePath[],
): UpdateOperation[] {
	const operations: UpdateOperation[] = [];
	const currentManifestEntries = collectCurrentManifestEntries(
		currentManifest,
		currentLock,
		updateTargets,
		readJsonText(sourceManifestContent),
	);

	const entries = [
		{
			path: ".agents/lock.json" as UpdateFilePath,
			sourceContent: sourceLockContent,
			currentContent: currentFiles[".agents/lock.json"] ?? "",
			hasConflict: (source: string, current: string): boolean =>
				hasUnsafeLockEdits(source, current),
			managedReason: "revision changed",
			defaultReason: "revision changed",
		},
		{
			path: ".agents/manifest.json" as UpdateFilePath,
			sourceContent: sourceManifestContent,
			currentContent: currentFiles[".agents/manifest.json"] ?? "",
			hasConflict: (source: string, current: string): boolean =>
				hasUnsafeManifestEdits(source, current),
			managedReason: "manifest commands changed",
			defaultReason: "manifest commands changed",
		},
	];

	for (const entry of entries) {
		const manifestEntry = currentManifestEntries[entry.path];
		const manifestOwner = manifestEntry?.owner ?? "managed";
		const owner =
			entry.path === ".agents/lock.json" &&
			manifestOwner === "project-owned" &&
			!entry.hasConflict(entry.sourceContent, entry.currentContent)
				? "managed"
				: manifestOwner;
		if (entry.sourceContent.length === 0) {
			continue;
		}

		const targetExists = Object.hasOwn(currentFiles, entry.path);
		if (!targetExists) {
			if (owner === "project-owned" || owner === "ignored") {
				operations.push({
					kind: "preserve-project-owned",
					path: entry.path,
					owner,
					reason:
						owner === "project-owned"
							? "manifest-owner-project-owned-missing"
							: "manifest-owner-ignored-missing",
				});
				continue;
			}
			operations.push({
				kind: "create",
				path: entry.path,
				owner,
				reason: "missing-target-file",
				nextContent: entry.sourceContent,
				diff: buildPatch(entry.path, "", entry.sourceContent),
			});
			continue;
		}

		const sameLockRevision =
			entry.path === ".agents/lock.json" &&
			hasEquivalentLockRevision(entry.sourceContent, entry.currentContent);
		if (entry.currentContent === entry.sourceContent || sameLockRevision) {
			operations.push({
				kind: "skip-identical",
				path: entry.path,
				owner,
				reason:
					entry.currentContent === entry.sourceContent
						? "same-content"
						: "same-revision",
			});
			continue;
		}

		if (
			entry.path === ".agents/manifest.json" ||
			entry.path === ".agents/lock.json"
		) {
			// AFOL merges these two files itself, key by key: every owner key
			// survives exactly, AFOL-owned keys receive the new value, and an
			// owner-invented value for an AFOL-owned key is one conflict per
			// key — never the whole file.
			const merge = mergeManagedJson(
				entry.path,
				entry.currentContent,
				entry.sourceContent,
			);
			if (merge.invalidJson) {
				operations.push({
					kind: "conflict",
					path: entry.path,
					owner: "conflict",
					reason:
						entry.path === ".agents/manifest.json"
							? "manifest-invalid-json"
							: "lock-invalid-json",
					diff: buildPatch(
						entry.path,
						entry.currentContent,
						entry.sourceContent,
					),
				});
				continue;
			}
			if (merge.keyConflicts.length > 0) {
				operations.push({
					kind: "conflict",
					path: entry.path,
					owner: "conflict",
					reason: "json-keys-owner-edited",
					keyConflicts: merge.keyConflicts,
					diff: buildPatch(entry.path, entry.currentContent, merge.merged),
				});
				continue;
			}
			if (merge.merged === entry.currentContent) {
				operations.push({
					kind: "skip-identical",
					path: entry.path,
					owner,
					reason: "same-content",
				});
				continue;
			}
			operations.push({
				kind: "update-managed",
				path: entry.path,
				owner,
				reason: entry.managedReason,
				nextContent: merge.merged,
				diff: buildPatch(entry.path, entry.currentContent, merge.merged),
			});
			continue;
		}

		if (
			(owner === "project-owned" || owner === "ignored") &&
			entry.hasConflict(entry.sourceContent, entry.currentContent)
		) {
			operations.push({
				kind: "conflict",
				path: entry.path,
				owner: "conflict",
				reason: "local-user-edit-or-unsafe",
				diff: buildPatch(entry.path, entry.currentContent, entry.sourceContent),
			});
			continue;
		}

		if (owner === "project-owned" || owner === "ignored") {
			operations.push({
				kind: "preserve-project-owned",
				path: entry.path,
				owner,
				reason: `manifest-owner-${owner}`,
			});
			continue;
		}

		if (owner === "conflict") {
			operations.push({
				kind: "conflict",
				path: entry.path,
				owner: "conflict",
				reason: "manifest-owner-conflict",
				diff: buildPatch(entry.path, entry.currentContent, entry.sourceContent),
			});
			continue;
		}

		const managedHash = manifestEntry?.hash;
		const currentHash = sha256Hex(entry.currentContent);
		if (managedHash !== undefined && currentHash !== managedHash) {
			operations.push({
				kind: "conflict",
				path: entry.path,
				owner,
				reason: "managed-hash-mismatch",
				diff: buildPatch(entry.path, entry.currentContent, entry.sourceContent),
			});
			continue;
		}

		if (
			managedHash === undefined &&
			entry.hasConflict(entry.sourceContent, entry.currentContent)
		) {
			operations.push({
				kind: "conflict",
				path: entry.path,
				owner,
				reason: "local-user-edit-or-unsafe",
				diff: buildPatch(entry.path, entry.currentContent, entry.sourceContent),
			});
			continue;
		}

		if (managedHash !== undefined && currentHash === managedHash) {
			const nextContent = safeManagedContent(
				entry.path,
				entry.currentContent,
				entry.sourceContent,
			);
			operations.push({
				kind: "update-managed",
				path: entry.path,
				owner,
				reason: entry.managedReason,
				nextContent,
				diff: buildPatch(entry.path, entry.currentContent, nextContent),
			});
			continue;
		}

		if (managedHash === undefined) {
			const nextContent = safeManagedContent(
				entry.path,
				entry.currentContent,
				entry.sourceContent,
			);
			operations.push({
				kind: "update-managed",
				path: entry.path,
				owner,
				reason: entry.defaultReason,
				nextContent,
				diff: buildPatch(entry.path, entry.currentContent, nextContent),
			});
		}
	}

	const templateFiles: TemplateFileMap = {};
	const genericCurrentFiles: Record<string, string> = {};
	const genericPaths = updateTargets.filter(
		(path) => !SPECIAL_UPDATE_TARGETS.has(path),
	);

	for (const path of genericPaths) {
		const templateEntry = DEFAULT_TEMPLATE_FILES[path];
		if (!templateEntry) {
			continue;
		}
		templateFiles[path] = templateEntry;
		if (Object.hasOwn(currentFiles, path)) {
			genericCurrentFiles[path] = currentFiles[path] ?? "";
		}
	}

	const genericManifest: Record<string, BootstrapManifestEntry> = {};
	for (const path of genericPaths) {
		const manifestEntry = currentManifestEntries[path];
		if (manifestEntry) {
			genericManifest[path] = manifestEntry;
		}
	}

	const genericPlan = planBootstrapOperations({
		templateFiles,
		currentFiles: genericCurrentFiles,
		manifest: genericManifest,
	});

	for (const operation of genericPlan.operations) {
		const templateEntry = templateFiles[operation.path];
		if (!templateEntry) {
			continue;
		}
		const currentContent = genericCurrentFiles[operation.path] ?? "";
		const nextContent = Buffer.from(
			templateEntry.contentBase64,
			"base64",
		).toString("utf8");
		const diff =
			operation.diffPreview ??
			(operation.kind === "create" ||
			operation.kind === "update-managed" ||
			operation.kind === "conflict"
				? buildPatch(operation.path, currentContent, nextContent)
				: undefined);
		let updateOperation: UpdateOperation;
		if (operation.kind === "create" || operation.kind === "update-managed") {
			updateOperation = {
				kind: operation.kind,
				path: operation.path,
				owner: operation.owner,
				reason: operation.reason,
				nextContent,
				diff: diff ?? buildPatch(operation.path, currentContent, nextContent),
			};
		} else if (operation.kind === "conflict") {
			updateOperation = {
				kind: "conflict",
				path: operation.path,
				owner: operation.owner,
				reason: operation.reason,
				diff: diff ?? buildPatch(operation.path, currentContent, nextContent),
			};
		} else {
			updateOperation = {
				kind: operation.kind,
				path: operation.path,
				owner: operation.owner,
				reason: operation.reason,
			};
		}
		operations.push(updateOperation);
	}

	return operations.sort((left, right) => left.path.localeCompare(right.path));
}

function collectRemovedTemplateOperations(
	projectRoot: string,
	removedPaths: readonly UpdateFilePath[],
): UpdateOperation[] {
	const manifest = readJsonText(
		readText(join(projectRoot, ".agents/manifest.json")),
	);
	const entries = collectCurrentManifestEntries(manifest, null, [
		...removedPaths,
	]);
	return removedPaths
		.filter((path) => existsSync(join(projectRoot, path)))
		.map((path) => {
			const entry = entries[path];
			const managedHashes = manifest?.managed_hashes;
			const directHash =
				managedHashes &&
				typeof managedHashes === "object" &&
				!Array.isArray(managedHashes) &&
				typeof (managedHashes as RawManifest)[path] === "string"
					? ((managedHashes as RawManifest)[path] as string)
					: undefined;
			if (entry?.owner === "project-owned" || entry?.owner === "ignored") {
				return {
					kind: "preserve-project-owned",
					path,
					owner: entry.owner,
					reason: "removed-template-project-owned",
				};
			}
			const absolutePath = join(projectRoot, path);
			if (
				(entry?.owner === "managed" || (!entry && directHash !== undefined)) &&
				(entry?.hash ?? directHash) !== undefined &&
				!statSync(absolutePath).isDirectory() &&
				sha256Hex(readText(absolutePath)) === (entry?.hash ?? directHash)
			) {
				return {
					kind: "remove-stale",
					path,
					owner: "managed",
					reason: "removed-from-template-managed-hash-match",
					diff: `remove stale managed template file: ${path}\n`,
				};
			}
			return {
				kind: "conflict",
				path,
				owner: "conflict",
				reason: "removed-template-missing-managed-hash",
				diff: `cannot safely remove stale template path without last managed hash: ${path}\n`,
			};
		});
}

function serializeOwnership(counts: OwnershipCounts): string {
	return MANAGED_OWNERSHIP.map((owner) => `${owner}:${counts[owner]}`).join(
		", ",
	);
}

export function checkTemplateUpdate(
	projectRoot: string,
	removedPaths: readonly UpdateFilePath[] = REMOVED_TEMPLATE_PATHS,
): UpdateCheckResult {
	const disabledAdapters = new Set(
		ADAPTER_IDS.filter(
			(id) => readAdapterConfigState(projectRoot, id) !== "enabled",
		).map((id) => ADAPTER_DEFINITIONS[id].mirrorPath),
	);
	const updateTargets = UPDATE_TARGETS.filter(
		(path) => !isAdapterPath(path) || !disabledAdapters.has(path),
	);
	const currentFiles: Record<string, string> = {};
	for (const path of updateTargets) {
		const absolutePath = join(projectRoot, path);
		if (existsSync(absolutePath)) {
			currentFiles[path] = readText(absolutePath);
		}
	}

	const currentLockContent = currentFiles[".agents/lock.json"] ?? "";
	const currentManifestContent = currentFiles[".agents/manifest.json"] ?? "";
	const currentLock = readJsonText(currentLockContent);
	const currentManifest = readJsonText(currentManifestContent);
	const sourceLockContent = readEmbeddedTemplateText(".agents/lock.json");
	const sourceManifestContent = readEmbeddedTemplateText(
		".agents/manifest.json",
	);
	const sourceLock = readJsonText(sourceLockContent);
	const sourceManifest = readJsonText(sourceManifestContent);

	const generatedOverlapPaths = new Set<string>();
	const ownershipRaw = currentManifest?.ownership;
	if (isObject(ownershipRaw)) {
		const generatedRaw = ownershipRaw.generated;
		const projectOwnedRaw = ownershipRaw["project-owned"];
		if (Array.isArray(generatedRaw) && Array.isArray(projectOwnedRaw)) {
			for (const templatePath of updateTargets) {
				const generatedHit = generatedRaw.some(
					(entry) =>
						typeof entry === "string" &&
						manifestTemplatePatterns(entry).some((pattern) =>
							isTemplatePathMatch(pattern, templatePath),
						),
				);
				const projectOwnedHit = projectOwnedRaw.some(
					(entry) =>
						typeof entry === "string" &&
						manifestTemplatePatterns(entry).some((pattern) =>
							isTemplatePathMatch(pattern, templatePath),
						),
				);
				if (generatedHit && projectOwnedHit) {
					generatedOverlapPaths.add(templatePath);
				}
			}
		}
	}

	const operations = planUpdateOperations(
		currentManifest,
		currentLock,
		sourceLockContent,
		sourceManifestContent,
		currentFiles,
		updateTargets,
	)
		.concat(collectRemovedTemplateOperations(projectRoot, removedPaths))
		.concat(planCompletionLockGitignore(projectRoot));
	for (const operation of operations) {
		if (
			operation.kind === "conflict" &&
			generatedOverlapPaths.has(operation.path)
		) {
			operation.reason = "project-owned-mark-on-generated-path";
		}
	}

	const hasSource = updateTargets.length > 0;
	const currentRevision = revisionOf(currentLock);
	const sourceRevision = revisionOf(sourceLock);
	const ownershipCurrent = collectOwnershipFromManifest(currentManifest);
	const ownershipSource = collectOwnershipFromManifest(sourceManifest);
	const changes = makeSummaryChanges(
		currentManifest,
		sourceManifest,
		currentLock,
		sourceLock,
		operations,
	);
	const filePreviews = buildFilePreviews(operations);

	return {
		hasSource,
		currentRevision,
		sourceRevision,
		upToDate:
			hasSource &&
			operations.every((operation) => operation.kind === "skip-identical"),
		changes,
		ownershipSource,
		ownershipCurrent,
		filePreviews,
		operations,
	};
}

type FormatUpdateCheckOptions = {
	verbose?: boolean;
	projectRoot?: string;
};

function operationSummary(result: UpdateCheckResult): {
	total: number;
	create: number;
	update: number;
	remove: number;
	conflict: number;
	preserve: number;
	conflictPaths: string[];
} {
	const summary = {
		total: 0,
		create: 0,
		update: 0,
		remove: 0,
		conflict: 0,
		preserve: 0,
		conflictPaths: [] as string[],
	};
	for (const operation of result.operations) {
		if (operation.kind === "skip-identical") {
			continue;
		}
		summary.total += 1;
		if (operation.kind === "create") {
			summary.create += 1;
			continue;
		}
		if (operation.kind === "update-managed") {
			summary.update += 1;
			continue;
		}
		if (operation.kind === "remove-stale") {
			summary.remove += 1;
			continue;
		}
		if (operation.kind === "conflict") {
			summary.conflict += 1;
			summary.conflictPaths.push(operation.path);
			continue;
		}
		if (operation.kind === "preserve-project-owned") {
			summary.preserve += 1;
		}
	}
	return summary;
}

function limitedPathLines(paths: string[], limit: number): string[] {
	const lines = paths.slice(0, limit).map((path) => `- ${path}`);
	const remaining = paths.length - lines.length;
	if (remaining > 0) {
		lines.push(`... ${remaining} more`);
	}
	return lines;
}

function limitedChangeLines(changes: string[], limit: number): string[] {
	const lines = changes.slice(0, limit).map((change) => `- ${change}`);
	const remaining = changes.length - lines.length;
	if (remaining > 0) {
		lines.push(`... ${remaining} more`);
	}
	return lines;
}

export function formatUpdateCheck(
	result: UpdateCheckResult,
	mode: UpdateMode,
	options: FormatUpdateCheckOptions = {},
): string {
	const preserveOnly =
		result.operations.some(
			(operation) => operation.kind === "preserve-project-owned",
		) &&
		!result.operations.some(
			(operation) =>
				operation.kind === "create" ||
				operation.kind === "update-managed" ||
				operation.kind === "remove-stale" ||
				operation.kind === "conflict",
		);
	const lines: string[] = [
		`update ${mode}: ${preserveOnly ? "preserved-only" : result.upToDate ? "up-to-date" : result.hasSource ? "changes available" : "no-source"}`,
		...(preserveOnly
			? ["No managed files changed; project-owned paths were preserved."]
			: []),
		`current revision: ${result.currentRevision}`,
		`source revision: ${result.sourceRevision}`,
		`ownership(current): ${serializeOwnership(result.ownershipCurrent)}`,
		`ownership(source): ${serializeOwnership(result.ownershipSource)}`,
	];

	if (mode === "check" && !options.verbose) {
		const summary = operationSummary(result);
		lines.push(
			`operations: total=${summary.total} create=${summary.create} update=${summary.update} remove=${summary.remove} conflict=${summary.conflict} preserve=${summary.preserve}`,
		);
		if (summary.conflictPaths.length > 0) {
			lines.push("conflicts:");
			lines.push(...limitedPathLines(summary.conflictPaths, 20));
		}
		if (summary.total > 0) {
			lines.push(
				"hint: run afol update preview --verbose for diff previews or afol update check --verbose for full details",
			);
		}
		return `${lines.join("\n")}\n`;
	}

	if ((mode === "preview" || mode === "apply") && !options.verbose) {
		const summary = operationSummary(result);
		lines.push(
			`operations: total=${summary.total} create=${summary.create} update=${summary.update} remove=${summary.remove} conflict=${summary.conflict} preserve=${summary.preserve}`,
		);
		if (summary.conflictPaths.length > 0) {
			lines.push("conflicts:");
			lines.push(...limitedPathLines(summary.conflictPaths, 20));
		}
	}

	if (result.changes.length > 0) {
		const label =
			mode === "preview"
				? "preview operations:"
				: mode === "apply"
					? "apply operations:"
					: "changes:";
		lines.push(label);
		lines.push(
			...limitedChangeLines(
				result.changes,
				options.verbose ? Number.MAX_SAFE_INTEGER : 80,
			),
		);
	}

	if (result.filePreviews.length > 0) {
		if (options.verbose) {
			lines.push("diff previews:");
			for (const preview of result.filePreviews) {
				lines.push(
					`${preview.path} [owner=${preview.owner}] ${preview.reason}`,
				);
				lines.push(preview.diff.trimEnd());
			}
		} else {
			lines.push(
				`diff previews: omitted in compact ${mode}; run afol update ${mode} --verbose for full diffs`,
			);
		}
	}

	if (mode === "apply") {
		const operations = options.verbose
			? result.operations
			: result.operations.filter(
					(operation) => operation.kind !== "skip-identical",
				);
		lines.push(`apply details (${operations.length} operations):`);
		const visibleOperations = options.verbose
			? operations
			: operations.slice(0, 80);
		for (const operation of visibleOperations) {
			lines.push(`${operation.kind} ${operation.path} ${operation.reason}`);
		}
		const remaining = operations.length - visibleOperations.length;
		if (remaining > 0) {
			lines.push(`... ${remaining} more`);
		}
	}

	if (mode === "apply") {
		const conflictOperations = result.operations.filter(
			(operation) => operation.kind === "conflict",
		);
		const conflictCount = conflictOperations.length;
		if (conflictCount > 0) {
			const _conflictReasons = new Map(
				conflictOperations.map(
					(operation) => [operation.path, operation.reason] as const,
				),
			);
			const invalidJson = conflictOperations.some(
				(operation) =>
					operation.reason === "manifest-invalid-json" ||
					operation.reason === "lock-invalid-json",
			);
			lines.push(
				"next step: nothing was written. One line per conflict below; the pasteable block at the end resolves everything it can. Then rerun afol update apply.",
			);
			const movesAside: string[] = [];
			const ownershipAdditions: string[] = [];
			const ownershipRemovals: string[] = [];
			const keyDrops = new Set<string>();
			for (const operation of conflictOperations) {
				const path = operation.path;
				if (
					operation.reason === "manifest-invalid-json" ||
					operation.reason === "lock-invalid-json"
				) {
					lines.push(
						`conflict-fix ${path}: the file is not valid JSON. Fix it by hand — nothing was written.`,
					);
					continue;
				}
				if (operation.reason === "json-keys-owner-edited") {
					for (const keyConflict of operation.keyConflicts ?? []) {
						keyDrops.add(keyConflict.key);
						lines.push(
							`conflict-fix ${path} key "${keyConflict.key}": your value ${JSON.stringify(keyConflict.ownerValue)} — AFOL owns this key; the new value is ${JSON.stringify(keyConflict.newValue)}. The block below accepts it; edit the file yourself to keep a different outcome.`,
						);
					}
					continue;
				}
				if (operation.reason === "project-owned-mark-on-generated-path") {
					ownershipRemovals.push(path);
					lines.push(
						`conflict-fix ${path}: this path is generated by AFOL and cannot be kept: the block below removes it from ownership.project-owned; AFOL rebuilds it from the template.`,
					);
					continue;
				}
				if (operation.reason === "generated-unrecognized-content") {
					movesAside.push(path);
					lines.push(
						`conflict-fix ${path}: generated by AFOL, but it holds text AFOL does not recognise. The block below moves your text aside to ${path}.owner-copy — or take the template instead: delete the file yourself before pasting.`,
					);
					continue;
				}
				if (path !== ".agents/manifest.json" && path !== ".agents/lock.json") {
					ownershipAdditions.push(path);
					lines.push(
						`conflict-fix ${path}: edited and unmarked. The block below marks it project-owned (cost: no later AFOL fixes) — or take the template instead: delete the file yourself before pasting.`,
					);
					continue;
				}
				lines.push(`conflict-fix ${path}: see the lines above.`);
			}
			if (!invalidJson && options.projectRoot) {
				// One self-contained python program does everything: it starts by
				// going to the project root, so it pastes correctly from any
				// folder, and it is the only command the owner needs.
				const pythonList = (items: string[]): string =>
					`[${items.map((item) => `"${item}"`).join(",")}]`;
				const steps: string[] = [
					"import json,os,shutil",
					`os.chdir("${options.projectRoot}")`,
				];
				if (movesAside.length > 0) {
					steps.push(
						`[(shutil.move(x,x+".owner-copy") if os.path.exists(x) else None) for x in ${pythonList(movesAside)}]`,
					);
				}
				const needsManifest =
					ownershipAdditions.length > 0 ||
					ownershipRemovals.length > 0 ||
					keyDrops.size > 0;
				if (needsManifest) {
					steps.push('p=".agents/manifest.json"');
					steps.push("m=json.load(open(p)) if os.path.exists(p) else {}");
					if (ownershipAdditions.length > 0 || ownershipRemovals.length > 0) {
						steps.push(
							'o=m.setdefault("ownership",{}).setdefault("project-owned",[])',
						);
					}
					if (ownershipAdditions.length > 0) {
						steps.push(
							`[o.append(x) for x in ${pythonList(ownershipAdditions)} if x not in o]`,
						);
					}
					if (ownershipRemovals.length > 0) {
						steps.push(
							`[o.remove(x) for x in ${pythonList(ownershipRemovals)} if x in o]`,
						);
					}
					if (keyDrops.size > 0) {
						steps.push(
							`[m.pop(k,None) for k in ${pythonList([...keyDrops].sort())}]`,
						);
					}
					steps.push('json.dump(m,open(p,"w"),indent=2)');
					steps.push('open(p,"a").write("\\n")');
				}
				lines.push(
					"to resolve, paste this whole block once — it is one command — then rerun afol update apply:",
				);
				lines.push(`cd '${options.projectRoot}'`);
				lines.push(`python3 -c '${steps.join(";")}'`);
			}
		}
	}

	return `${lines.join("\n")}\n`;
}
