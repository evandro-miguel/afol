import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
	type ResolvedProjectPaths,
	resolveProjectPaths,
} from "../project/paths";

export type SkillEntry = {
	name: string;
	path: string;
	description: string;
};

function searchWords(value: string): string[] {
	return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function positiveDescription(description: string): string {
	const exclusion = /\bdo not (?:use|activate)\b/i;
	if (!exclusion.test(description)) return description;
	// Split before filtering so a later supported use survives. Keep example
	// abbreviations and filename dots inside the same clause.
	const boundary =
		/(?:(?<!\b(?:e\.g|i\.e))\.|[!?;])[)"'”’\]]*\s+|(?<=\))\s+(?=(?:also )?use\b)/i;
	return description
		.split(boundary)
		.map((clause) => clause.split(exclusion, 1)[0])
		.join(" ");
}

function frontmatterBlock(content: string): Record<string, unknown> {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
	if (!match?.[1]) {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(match[1]);
	} catch {
		return {};
	}
	return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
		? (parsed as Record<string, unknown>)
		: {};
}

function skillFromDir(
	projectPaths: ResolvedProjectPaths,
	dirName: string,
): SkillEntry | null {
	const skillFile = join(projectPaths.abs.skillsDir, dirName, "SKILL.md");
	if (!existsSync(skillFile)) {
		return null;
	}
	const content = readFileSync(skillFile, "utf8");
	const metadata = frontmatterBlock(content);
	return {
		name:
			typeof metadata.name === "string" && metadata.name.trim()
				? metadata.name.trim()
				: dirName.split(/[\\/]/).pop() || dirName,
		path: `${projectPaths.skillsDir}/${dirName}/SKILL.md`,
		description:
			typeof metadata.description === "string" && metadata.description.trim()
				? metadata.description.trim().replace(/\s+/g, " ")
				: "",
	};
}

function safeSkillDirEntries(dir: string) {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

function listSkillDirs(skillsRoot: string, dir: string = skillsRoot): string[] {
	const entries = safeSkillDirEntries(dir);
	return entries
		.filter((entry) => entry.isDirectory())
		.flatMap((entry) => {
			const child = join(dir, entry.name);
			if (existsSync(join(child, "SKILL.md"))) {
				return [relative(skillsRoot, child).replaceAll("\\", "/")];
			}
			return listSkillDirs(skillsRoot, child);
		});
}

export function listSkills(projectRoot: string): SkillEntry[] {
	const projectPaths = resolveProjectPaths(projectRoot);
	const skillsRoot = projectPaths.abs.skillsDir;
	if (!existsSync(skillsRoot)) {
		return [];
	}
	return listSkillDirs(skillsRoot)
		.map((dirName) => skillFromDir(projectPaths, dirName))
		.filter((entry): entry is SkillEntry => entry !== null)
		.sort(
			(a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path),
		);
}

export function findSkill(
	projectRoot: string,
	identifier: string,
): SkillEntry | null {
	const needle = identifier.trim().toLowerCase();
	if (!needle) {
		return null;
	}
	const matches = listSkills(projectRoot).filter(
		(skill) => skill.name.toLowerCase() === needle,
	);
	if (matches.length > 1) {
		throw new Error(
			`Ambiguous skill name: ${identifier}. Matches: ${matches.map((skill) => skill.path).join(", ")}`,
		);
	}
	return matches[0] ?? null;
}

function matchSkills(
	skills: SkillEntry[],
	query: string,
	scope: "search" | "context",
): SkillEntry[] {
	const needle = query.trim().toLowerCase();
	if (!needle) return [];
	const terms = searchWords(needle);
	if (scope === "context" && !terms.length) return [];
	const phrases: SkillEntry[] = [];
	const allTerms: SkillEntry[] = [];
	for (const skill of skills) {
		const values = [skill.name, positiveDescription(skill.description)];
		// All installed skills share a directory and filename. Neither signals relevance.
		if (scope === "search") values.push(skill.path);
		const words = new Set(searchWords(values.join(" ")));
		const coversTerms = terms.every((term) => words.has(term));
		// Explicit searches accept fragments. A surface like UI must not match continuity.
		if (scope === "context" && !coversTerms) continue;
		if (values.some((value) => value.toLowerCase().includes(needle))) {
			phrases.push(skill);
		} else if (terms.length > 1 && coversTerms) {
			allTerms.push(skill);
		}
	}
	return phrases.length ? phrases : allTerms;
}

export function searchSkills(projectRoot: string, query: string): SkillEntry[] {
	return matchSkills(listSkills(projectRoot), query, "search");
}

export function suggestSkills(
	projectRoot: string,
	surface: string,
	role: string,
): SkillEntry[] {
	const skills = listSkills(projectRoot);
	if (surface && role) {
		const matches = matchSkills(skills, `${surface} ${role}`, "context");
		if (matches.length) return matches;
	}
	return matchSkills(skills, surface || role, "context");
}
