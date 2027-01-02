import { randomUUID } from "node:crypto";
import {
	chmodSync,
	chownSync,
	existsSync,
	mkdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	syncDirectoryDurablyIfSupported,
	syncFileDurably,
} from "./durable-sync";

import { assertReplacementMetadata } from "./replacement-metadata";

/**
 * Exact matcher for the temporary files atomicWrite creates for `fileName`
 * in the same directory: `.<label>.<pid>.<uuid>.tmp`. Recovery uses it to
 * remove only AFOL's own interrupted writes — never a wide `*.tmp`.
 */
export function isAfolAtomicTempName(
	fileName: string,
	candidate: string,
): boolean {
	const label = sanitizeTempLabel(fileName).slice(0, 64);
	const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(
		`^\\.${escaped}\\.\\d+\\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\.tmp$`,
	).test(candidate);
}

function sanitizeTempLabel(path: string): string {
	return path
		.replace(/[\\/:*?"<>|]/g, "_")
		.replace(/\.{2,}/g, "_")
		.replace(/\s+/g, "-")
		.replace(/^$/g, "file");
}

export function atomicWriteText(
	path: string,
	content: string,
	options: { syncDirectory?: boolean; mode?: number } = {},
): void {
	atomicWrite(path, content, options);
}

export function atomicWriteTextPreservingMetadata(
	path: string,
	content: string,
	metadata: { mode: number; uid: number; gid: number },
): void {
	atomicWrite(path, content, metadata);
}

export function atomicWriteBytes(
	path: string,
	content: Uint8Array,
	options: {
		syncDirectory?: boolean;
		mode?: number;
		uid?: number;
		gid?: number;
	} = {},
): void {
	atomicWrite(path, content, options);
}

function atomicWrite(
	path: string,
	content: string | Uint8Array,
	options: {
		syncDirectory?: boolean;
		mode?: number;
		uid?: number;
		gid?: number;
	} = {},
): void {
	assertReplacementMetadata(path);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });
	const tempPath = join(
		dir,
		`.${sanitizeTempLabel(basename(path)).slice(0, 64)}.${process.pid}.${randomUUID()}.tmp`,
	);
	try {
		writeFileSync(tempPath, content, {
			flag: "wx",
			...(options.mode === undefined ? {} : { mode: options.mode & 0o7777 }),
		});
		if (
			options.uid !== undefined &&
			options.gid !== undefined &&
			process.platform !== "win32"
		) {
			try {
				chownSync(tempPath, options.uid, options.gid);
			} catch (error) {
				if (
					["EPERM", "EACCES"].includes(
						(error as NodeJS.ErrnoException).code ?? "",
					)
				)
					throw new Error(
						`Cannot preserve ownership of ${path}. Retry as the original owner in a checkout with matching group access.`,
						{ cause: error },
					);
				throw error;
			}
		}
		if (options.mode !== undefined) chmodSync(tempPath, options.mode & 0o7777);
		syncFileDurably(tempPath);
		assertReplacementMetadata(path);
		renameSync(tempPath, path);
		if (options.syncDirectory !== false) {
			syncDirectoryDurablyIfSupported(dir);
		}
	} catch (error) {
		if (existsSync(tempPath)) {
			rmSync(tempPath, { force: true });
		}
		throw error;
	}
}
