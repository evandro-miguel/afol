import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listHooks } from "../catalog/hooks.ts";

export type ProjectCheck = { command: string; source: string };

const MAX_CHECKS = 3;
const TESTISH_SCRIPT =
	/^(test|check|validate|typecheck|lint|qa|verify|ci|build)(:|$|:?\w*$)/i;

function declaredValidationCommands(root: string): ProjectCheck[] {
	try {
		const hooks = listHooks(root, {});
		const out: ProjectCheck[] = [];
		for (const hook of hooks) {
			if (!hook.enabled) continue;
			for (const command of hook.contributions.validationCommands) {
				out.push({
					command,
					source: ".afol/adm/hooks/index.json",
				});
			}
		}
		return out;
	} catch {
		return [];
	}
}

const AGENTS_CMD_RE =
	/`((?:bun|npm|pnpm|yarn|python3?|pytest|just|make|cargo|go)\s[^`]{2,60})`/g;
const AGENTS_NOISE =
	/cd |git |afol |\.\.\.|<|>|\[|rm |mv |cp |chmod|mkdir|echo/;

/** Commands the project documents for itself in AGENTS.md — owner-intent
 * proof shapes, e.g. the "Commands" or verification sections. */
function agentsMdChecks(root: string): ProjectCheck[] {
	const path = join(root, "AGENTS.md");
	if (!existsSync(path)) return [];
	try {
		const text = readFileSync(path, "utf8");
		const out: ProjectCheck[] = [];
		const seen = new Set<string>();
		for (const match of text.matchAll(AGENTS_CMD_RE)) {
			const command = (match[1] ?? "").trim();
			if (AGENTS_NOISE.test(command)) continue;
			if (!/test|check|validate|typecheck|lint|pytest|verify|qa/.test(command))
				continue;
			if (seen.has(command)) continue;
			seen.add(command);
			out.push({ command, source: "AGENTS.md" });
			if (out.length >= 2) break;
		}
		return out;
	} catch {
		return [];
	}
}

function packageJsonChecks(root: string): ProjectCheck[] {
	const path = join(root, "package.json");
	if (!existsSync(path)) return [];
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as {
			scripts?: Record<string, string>;
		};
		const scripts = Object.keys(parsed.scripts ?? {}).filter((name) =>
			TESTISH_SCRIPT.test(name),
		);
		if (scripts.length === 0) return [];
		const runner =
			existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"))
				? "bun run"
				: "npm run";
		const preferred = ["test", "check", "validate", "typecheck", "lint"];
		const rank = (name: string): number => {
			const idx = preferred.findIndex(
				(p) => name === p || name.startsWith(`${p}:`),
			);
			// exact aggregate names before their namespaced variants
			return (idx === -1 ? 99 : idx) * 10 + (name.includes(":") ? 1 : 0);
		};
		scripts.sort((a, b) => rank(a) - rank(b));
		return scripts.slice(0, 2).map((name) => ({
			command: `${runner} ${name}`,
			source: "package.json",
		}));
	} catch {
		return [];
	}
}

function pytestCheck(root: string): ProjectCheck[] {
	// a bare tests/ directory is not enough: node projects have them too.
	const pythonMarked =
		existsSync(join(root, "pytest.ini")) ||
		existsSync(join(root, "pyproject.toml")) ||
		existsSync(join(root, "conftest.py")) ||
		existsSync(join(root, "uv.lock"));
	if (!pythonMarked) return [];
	if (existsSync(join(root, "uv.lock"))) {
		return [
			{
				command: "uv run --locked python -m pytest",
				source: "uv.lock + pytest suite",
			},
			{ command: "uv run pytest", source: "uv.lock + pytest suite" },
		];
	}
	return [{ command: "python3 -m pytest", source: "pytest suite" }];
}

function cargoCheck(root: string): ProjectCheck[] {
	if (!existsSync(join(root, "Cargo.toml"))) return [];
	return [{ command: "cargo test", source: "Cargo.toml" }];
}

function justfileChecks(root: string): ProjectCheck[] {
	const path = existsSync(join(root, "justfile"))
		? join(root, "justfile")
		: join(root, "Justfile");
	if (!existsSync(path)) return [];
	try {
		const out: ProjectCheck[] = [];
		for (const line of readFileSync(path, "utf8").split("\n")) {
			const match = /^([a-zA-Z][\w-]*)[\s:]/.exec(line);
			if (!match) continue;
			const name = match[1] ?? "";
			if (!/test|check|validate|verify|qa/i.test(name)) continue;
			out.push({ command: `just ${name}`, source: "justfile" });
			if (out.length >= 2) break;
		}
		return out;
	} catch {
		return [];
	}
}

function rootScriptChecks(root: string): ProjectCheck[] {
	try {
		const names = readdirSync(root)
			.filter((name) =>
				/^(validate|check|verify|test|qa)[\w.-]*\.(sh|py|ps1)$/.test(name),
			)
			.sort();
		return names.slice(0, 2).map((name) => ({
			command: `./${name}`,
			source: "root script",
		}));
	} catch {
		return [];
	}
}

function scriptChecks(root: string): ProjectCheck[] {
	const dir = join(root, "scripts");
	if (!existsSync(dir)) return [];
	try {
		const names = readdirSync(dir)
			.filter((name) => /validate|check|verify|test|qa/i.test(name))
			.filter((name) => /\.(sh|py|ts|js|ps1)$/.test(name))
			.sort();
		return names.slice(0, 2).map((name) => ({
			command: `scripts/${name}`,
			source: "scripts/",
		}));
	} catch {
		return [];
	}
}

/** Read-only detection of how this project proves work: declared hook
 * validation_commands first (they always win), then the project's own files.
 * At most 3 commands, each with the file it came from. Runs nothing. */
export function detectProjectChecks(root: string): ProjectCheck[] {
	const declared = declaredValidationCommands(root);
	const detected = [
		...agentsMdChecks(root),
		...packageJsonChecks(root),
		...pytestCheck(root),
		...cargoCheck(root),
		...justfileChecks(root),
		...scriptChecks(root),
		...rootScriptChecks(root),
	];
	const seen = new Set<string>();
	const out: ProjectCheck[] = [];
	for (const check of [...declared, ...detected]) {
		if (seen.has(check.command)) continue;
		seen.add(check.command);
		out.push(check);
		if (out.length >= MAX_CHECKS) break;
	}
	return out;
}

/** One-line summary for status and the weak-proof warning, empty when none. */
export function formatProjectChecks(root: string): string {
	const checks = detectProjectChecks(root);
	if (checks.length === 0) return "";
	const shown = checks
		.map((check) => `${check.command} (${check.source})`)
		.join("; ");
	return `project checks: ${shown}`;
}
