import { createHash } from "node:crypto";
import { readBoundedSourceRange } from "../io/safe-source";

/** Read binary proof in bounded windows and reject source replacement between windows. */
export function* proofChunks(path: string, limit = Number.MAX_SAFE_INTEGER) {
	let offset = 0;
	let size = limit;
	let identity: string | undefined;
	do {
		const read = readBoundedSourceRange(path, "artifact proof", {
			offset,
			maxBytes: Math.max(1, Math.min(1024 * 1024, limit - offset)),
		});
		const current = JSON.stringify(read.sourceIdentity);
		if (identity !== undefined && current !== identity)
			throw new Error("Artifact proof changed between reads.");
		identity = current;
		size = Math.min(read.totalBytes, limit);
		if (offset < size && !read.bytes.length)
			throw new Error("Artifact proof read made no progress.");
		if (offset < size) yield read.bytes;
		offset += read.bytes.length;
	} while (offset < size);
}

export function proofDigest(path: string, limit?: number) {
	const hash = createHash("sha256");
	for (const chunk of proofChunks(path, limit)) hash.update(chunk);
	return hash.digest("hex");
}
