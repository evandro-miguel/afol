import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	rebuildFilesIndex,
	rebuildRulesIndex,
	rebuildSkillsIndex,
	rebuildSpecsIndex,
	validateFilesIndex,
	validateRulesIndex,
	validateSkillsIndex,
	validateSpecsIndex,
} from "../local-state/project-indexes";
import {
	rebuildWorkBenchIndex,
	validateWorkBenchIndex,
} from "../local-state/workbench-index";
import { resolveProjectPaths } from "../project/paths";

export const CLOSE_LOCAL_STATE_REPAIR_COMMAND = "afol local-state rebuild";

export type CloseLocalStateIndexPresence = {
	workbench: boolean;
	rules: boolean;
	skills: boolean;
	specs: boolean;
	files: boolean;
};

function indexPath(root: string, name: string): string {
	return join(resolveProjectPaths(root).abs.dataIndexDir, name);
}

export function captureCloseLocalStateIndexPresence(
	root: string,
): CloseLocalStateIndexPresence {
	return {
		workbench: existsSync(indexPath(root, "workbench.json")),
		rules: existsSync(indexPath(root, "rules.json")),
		skills: existsSync(indexPath(root, "skills.json")),
		specs: existsSync(indexPath(root, "specs.json")),
		files: existsSync(indexPath(root, "files.json")),
	};
}

function isStale(result: { ok: boolean; message: string }): boolean {
	return !result.ok && result.message.startsWith("stale ");
}

export function refreshCloseLocalStateIndexes(
	root: string,
	presentBeforeClose: CloseLocalStateIndexPresence,
	options: { workbenchOnly?: boolean } = {},
): void {
	if (presentBeforeClose.workbench && isStale(validateWorkBenchIndex(root))) {
		rebuildWorkBenchIndex(root);
	}
	if (options.workbenchOnly) {
		return;
	}
	if (presentBeforeClose.rules && isStale(validateRulesIndex(root))) {
		rebuildRulesIndex(root);
	}
	if (presentBeforeClose.skills && isStale(validateSkillsIndex(root))) {
		rebuildSkillsIndex(root);
	}
	if (presentBeforeClose.specs && isStale(validateSpecsIndex(root))) {
		rebuildSpecsIndex(root);
	}
	if (presentBeforeClose.files && isStale(validateFilesIndex(root))) {
		rebuildFilesIndex(root);
	}
}
