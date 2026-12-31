import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { DirectoryLock, FileLock } from "./types";

const SECRET_SEGMENT =
	/^(?:\.env(?:\..*)?|\.ssh|\.gnupg|secrets?|credentials?|keys?)$/i;

export function sha256Bytes(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

export function sha256File(path: string): string {
	return sha256Bytes(readFileSync(path));
}

export function assertSafeRelativePath(path: string): void {
	if (
		!path ||
		path.startsWith("/") ||
		/^[A-Za-z]:[\\/]/.test(path) ||
		path.includes("\\") ||
		path.split("/").some((part) => !part || part === "." || part === "..")
	) {
		throw new Error(`unsafe relative path: ${path}`);
	}
}

function assertSafeTreeEntry(path: string): void {
	for (const segment of path.split(/[\\/]/)) {
		if (SECRET_SEGMENT.test(segment))
			throw new Error(`secret-like path is not benchmark input: ${path}`);
	}
}

function listFiles(root: string, current = root): string[] {
	const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	const files: string[] = [];
	for (const entry of entries) {
		const absolute = join(current, entry.name);
		const rel = relative(root, absolute).replaceAll(sep, "/");
		assertSafeTreeEntry(rel);
		if (entry.isSymbolicLink())
			throw new Error(`symlink rejected in benchmark fixture: ${rel}`);
		if (entry.isDirectory()) {
			files.push(...listFiles(root, absolute));
			continue;
		}
		if (!entry.isFile()) throw new Error(`non-file fixture entry: ${rel}`);
		files.push(rel);
	}
	return files;
}

export function lockDirectory(
	root: string,
	displayPath: string,
): DirectoryLock {
	const resolved = resolve(root);
	if (!existsSync(resolved) || !statSync(resolved).isDirectory())
		throw new Error(`missing fixture directory: ${displayPath}`);
	const files = listFiles(resolved).map((path): FileLock => {
		const bytes = readFileSync(join(resolved, path));
		return {
			path,
			sha256: sha256Bytes(bytes),
			bytes: bytes.byteLength,
		};
	});
	const canonical = files
		.map((file) => `${file.path}\0${file.sha256}\0${file.bytes.toString(10)}\n`)
		.join("");
	return {
		path: displayPath,
		sha256: sha256Bytes(canonical),
		bytes: files.reduce((sum, file) => sum + file.bytes, 0),
		file_count: files.length,
		files,
	};
}

export function verifyDirectoryLock(
	root: string,
	expected: DirectoryLock,
): string[] {
	try {
		const actual = lockDirectory(root, expected.path);
		if (actual.sha256 !== expected.sha256)
			return [`fixture-digest-mismatch:${expected.path}`];
		return [];
	} catch (error) {
		return [`fixture-unreadable:${expected.path}:${(error as Error).message}`];
	}
}

export function copyDirectoryLocked(
	source: string,
	target: string,
	expected?: DirectoryLock,
): void {
	const lock = lockDirectory(source, expected?.path ?? basename(source));
	if (expected && lock.sha256 !== expected.sha256)
		throw new Error(`directory digest mismatch: ${expected.path}`);
	rmSync(target, { recursive: true, force: true });
	mkdirSync(target, { recursive: true });
	for (const file of lock.files) {
		const destination = join(target, file.path);
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(join(source, file.path), destination);
	}
}

export function overlayDirectoryLocked(
	source: string,
	target: string,
	expected: DirectoryLock,
): void {
	const lock = lockDirectory(source, expected.path);
	if (lock.sha256 !== expected.sha256)
		throw new Error(`directory digest mismatch: ${expected.path}`);
	mkdirSync(target, { recursive: true });
	for (const file of lock.files) {
		const destination = join(target, file.path);
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(join(source, file.path), destination);
	}
}

export function directorySizeBytes(root: string): number {
	if (!existsSync(root)) return 0;
	let total = 0;
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const absolute = join(current, entry.name);
			if (entry.isSymbolicLink()) {
				total += lstatSync(absolute).size;
			} else if (entry.isDirectory()) {
				walk(absolute);
			} else if (entry.isFile()) {
				total += lstatSync(absolute).size;
			}
		}
	};
	walk(root);
	return total;
}

export function cleanDirectory(root: string): void {
	rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });
}

export function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	const data = `${JSON.stringify(value, null, 2)}\n`;
	writeFileSync(path, data);
}

export function fileLock(path: string, displayPath: string): FileLock {
	const data = readFileSync(path);
	return {
		path: displayPath,
		sha256: sha256Bytes(data),
		bytes: data.byteLength,
	};
}
