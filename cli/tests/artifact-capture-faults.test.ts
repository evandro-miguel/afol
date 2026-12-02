import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	pendingArtifacts,
	recoverArtifact,
	saveArtifact,
} from "../services/artifacts/storage";
import { removeEvolutionTestRoot } from "./evolution-test-support";

function fixture(): string {
	const root = fs.mkdtempSync(join(tmpdir(), "capture-faults-"));
	fs.mkdirSync(join(root, ".afol"));
	fs.writeFileSync(
		join(root, ".afol/config.json"),
		JSON.stringify({
			schema_version: 1,
			project: {
				id: "5f2d8c1e-9a44-4d7a-8f21-64c0f0a11c77",
				name: "capture-faults",
				timezone: "UTC",
			},
			paths: { wb_dir: ".afol/wb", records_dir: ".afol/records" },
		}),
	);
	return root;
}

function markdownFiles(root: string): string[] {
	return fs
		.readdirSync(root, { recursive: true })
		.filter((path) => typeof path === "string" && path.endsWith(".md"))
		.map(String);
}

function input(root: string) {
	return {
		root,
		kind: "note",
		text: "durable fault-matrix content",
		record: "R-fault",
		requestId: "one-request",
	};
}

function errno(code: string): Error {
	return Object.assign(new Error(`controlled ${code}`), { code });
}

function isPublicationFd(fd: number): boolean {
	return fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith(".md.tmp");
}

function markerName(requestId: string): string {
	return `${createHash("sha256").update(requestId).digest("hex")}.json`;
}

describe.skipIf(process.platform !== "linux")(
	"capture durability faults",
	() => {
		for (const code of ["ENOSPC", "EACCES"]) {
			for (const point of ["open", "write", "fsync", "link"] as const) {
				test(`${code} at publication ${point} preserves a recoverable single request`, () => {
					const root = fixture();
					let injected = false;
					const originalOpen = fs.openSync;
					const originalWrite = fs.writeSync;
					const originalSync = fs.fsyncSync;
					const originalLink = fs.linkSync;
					const trigger = () => {
						injected = true;
						throw errno(code);
					};
					const spies = [
						spyOn(fs, "openSync").mockImplementation((...args) => {
							if (point === "open" && String(args[0]).endsWith(".md.tmp"))
								trigger();
							return originalOpen(...args);
						}),
						spyOn(fs, "writeSync").mockImplementation((...args) => {
							if (point === "write" && isPublicationFd(args[0])) trigger();
							return Reflect.apply(originalWrite, fs, args);
						}),
						spyOn(fs, "fsyncSync").mockImplementation((fd) => {
							if (point === "fsync" && isPublicationFd(fd)) trigger();
							return originalSync(fd);
						}),
						spyOn(fs, "linkSync").mockImplementation((...args) => {
							if (point === "link" && String(args[0]).endsWith(".md.tmp"))
								trigger();
							return originalLink(...args);
						}),
					];
					try {
						expect(() => saveArtifact(input(root))).toThrow(
							`controlled ${code}`,
						);
						expect(injected).toBe(true);
						expect(markdownFiles(root)).toEqual([]);
						for (const spy of spies) spy.mockRestore();
						const recovered = saveArtifact(input(root));
						expect(recovered.persisted).toBe(true);
						expect(recovered.request_state).toBe("committed");
						expect(saveArtifact(input(root))).toMatchObject({
							path: recovered.path,
							content_digest: recovered.content_digest,
							duplicate: true,
						});
						expect(markdownFiles(root)).toEqual([recovered.path]);
					} finally {
						for (const spy of spies) spy.mockRestore();
						removeEvolutionTestRoot(root);
					}
				});
			}
		}

		for (const failRename of [1, 2]) {
			test(`request marker rename failure ${failRename} leaves honest recoverable state`, () => {
				const root = fixture();
				const original = fs.renameSync;
				let calls = 0;
				const spy = spyOn(fs, "renameSync").mockImplementation((...args) => {
					if (String(args[1]).endsWith(".json") && ++calls === failRename)
						throw errno("ENOSPC");
					return original(...args);
				});
				try {
					if (failRename === 1) {
						expect(() => saveArtifact(input(root))).toThrow(
							"controlled ENOSPC",
						);
						expect(markdownFiles(root)).toEqual([]);
					} else {
						expect(saveArtifact(input(root))).toMatchObject({
							persisted: true,
							request_state: "prepared",
						});
						expect(markdownFiles(root)).toHaveLength(1);
					}
					expect(calls).toBe(failRename);
					spy.mockRestore();
					const recovered = saveArtifact(input(root));
					expect(recovered.request_state).toBe("committed");
					expect(markdownFiles(root)).toEqual([recovered.path]);
					expect(saveArtifact(input(root)).duplicate).toBe(true);
				} finally {
					spy.mockRestore();
					removeEvolutionTestRoot(root);
				}
			});
		}

		for (const point of [
			"afterIntent",
			"afterTempOpen",
			"afterLink",
			"afterPublication",
			"beforeCompletion",
			"afterCompletion",
		]) {
			test.each(["keyed", "unkeyed"])(
				`%s process termination at ${point} recovers the original request without duplication`,
				(mode) => {
					const root = fixture();
					try {
						const original = input(root);
						const { requestId, ...unkeyed } = original;
						const request =
							mode === "keyed" ? { ...unkeyed, requestId } : unkeyed;
						const storage = join(
							import.meta.dir,
							"../services/artifacts/storage.ts",
						);
						const result = spawnSync(
							process.execPath,
							[
								"-e",
								`import { saveArtifact } from ${JSON.stringify(storage)}; saveArtifact(${JSON.stringify(request)}, { ${point}: () => process.exit(85) });`,
							],
							{ encoding: "utf8", timeout: 5_000 },
						);
						expect(result.status).toBe(85);
						expect(result.stderr).toBe("");
						expect(markdownFiles(root)).toHaveLength(
							["afterIntent", "afterTempOpen"].includes(point) ? 0 : 1,
						);
						if (point === "afterIntent")
							expect(fs.existsSync(join(root, ".afol/records"))).toBe(false);
						// Model restart after the documented stale-lock grace period. Only
						// this fixture's dead child locks are aged; live-lock tests are separate.
						const aged = Date.now() - 60_000;
						const locks = fs
							.readdirSync(root, { recursive: true })
							.filter(
								(path) => typeof path === "string" && path.endsWith(".lock"),
							);
						expect(locks).toHaveLength(1);
						for (const lock of locks) {
							const path = join(root, String(lock));
							const metadata = JSON.parse(fs.readFileSync(path, "utf8"));
							expect(metadata.pid).toBe(result.pid);
							fs.writeFileSync(
								path,
								JSON.stringify({
									...metadata,
									acquired_at: new Date(aged).toISOString(),
								}),
							);
							fs.utimesSync(path, aged / 1000, aged / 1000);
						}
						const receipts = join(root, ".afol/state/artifact-save-receipts");
						const intents = fs.readdirSync(receipts);
						expect(intents).toHaveLength(1);
						if (!intents[0]) throw new Error("missing request intent");
						const intent = JSON.parse(
							fs.readFileSync(join(receipts, intents[0]), "utf8"),
						);
						if (mode === "unkeyed") expect(intent.request_id).toMatch(/^op-/);
						const unfinished = pendingArtifacts(root);
						expect(unfinished.coverage).toBe("complete");
						expect(unfinished.pending.map((row) => row.request_id)).toEqual(
							intent.state === "prepared" ? [intent.request_id] : [],
						);
						const replay = { ...request, requestId: intent.request_id };
						if (point === "afterIntent" || point === "afterTempOpen") {
							expect(() => recoverArtifact(root, intent.request_id)).toThrow(
								point === "afterIntent"
									? "publication is incomplete"
									: "publication is incomplete",
							);
						}
						const recovered = ["afterIntent", "afterTempOpen"].includes(point)
							? saveArtifact(replay)
							: recoverArtifact(root, intent.request_id);
						expect(recovered.persisted).toBe(true);
						expect(recovered.request_state).toBe("committed");
						expect(saveArtifact(replay)).toMatchObject({
							path: recovered.path,
							content_digest: recovered.content_digest,
							duplicate: true,
						});
						expect(markdownFiles(root)).toEqual([recovered.path]);
						if (mode === "unkeyed") {
							const independent = saveArtifact(request);
							expect(independent.request_id).not.toBe(recovered.request_id);
							expect(independent.artifact_id).not.toBe(recovered.artifact_id);
						}
					} finally {
						removeEvolutionTestRoot(root);
					}
				},
			);
		}

		test("pending discovery scans past committed markers beyond the first 512", () => {
			const root = fixture();
			try {
				saveArtifact(input(root));
				const directory = join(root, ".afol/state/artifact-save-receipts");
				const existingName = fs.readdirSync(directory)[0];
				if (!existingName) throw new Error("missing seed request marker");
				const seed = JSON.parse(
					fs.readFileSync(join(directory, existingName), "utf8"),
				);
				const committedIds = Array.from(
					{ length: 520 },
					(_, index) => `committed-${index}`,
				);
				for (const requestId of committedIds) {
					fs.writeFileSync(
						join(directory, markerName(requestId)),
						JSON.stringify({ ...seed, request_id: requestId }),
					);
				}
				const directoryHandle = fs.opendirSync(directory);
				const names: string[] = [];
				try {
					for (
						let entry = directoryHandle.readSync();
						entry;
						entry = directoryHandle.readSync()
					)
						names.push(entry.name);
				} finally {
					directoryHandle.closeSync();
				}
				const lateName = names
					.slice(512)
					.find((candidate) =>
						committedIds.some(
							(requestId) => markerName(requestId) === candidate,
						),
					);
				if (!lateName) throw new Error("missing late request marker");
				const requestId = committedIds.find(
					(candidate) => markerName(candidate) === lateName,
				);
				if (!requestId) throw new Error("late marker has no test request id");
				const name = markerName(requestId);
				fs.writeFileSync(
					join(directory, lateName),
					JSON.stringify({ ...seed, state: "prepared", request_id: requestId }),
				);
				expect(lateName).toBe(name);
				expect(names.indexOf(lateName)).toBeGreaterThanOrEqual(512);
				const result = pendingArtifacts(root);
				expect(result).toMatchObject({
					coverage: "complete",
					pending: [
						{
							request_id: requestId,
							owner: seed.receipt.owner,
							artifact_id: seed.receipt.artifact_id,
						},
					],
				});
			} finally {
				removeEvolutionTestRoot(root);
			}
		});

		test("pending discovery exposes a cursor for more than eight captures", () => {
			const root = fixture();
			try {
				saveArtifact(input(root));
				const directory = join(root, ".afol/state/artifact-save-receipts");
				const existingName = fs.readdirSync(directory)[0];
				if (!existingName) throw new Error("missing seed request marker");
				const seed = JSON.parse(
					fs.readFileSync(join(directory, existingName), "utf8"),
				);
				const requestIds = Array.from(
					{ length: 9 },
					(_, index) => `interrupted-${index}`,
				);
				for (const requestId of requestIds) {
					fs.writeFileSync(
						join(directory, markerName(requestId)),
						JSON.stringify({
							...seed,
							state: "prepared",
							request_id: requestId,
						}),
					);
				}
				fs.writeFileSync(join(directory, "zz-not-a-marker"), "stray");
				const first = pendingArtifacts(root);
				expect(first.pending).toHaveLength(8);
				expect(first.coverage).toBe("partial");
				expect(first.next_cursor).toBe(
					markerName(first.pending.at(-1)?.request_id ?? ""),
				);
				const second = pendingArtifacts(root, first.next_cursor ?? undefined);
				expect(second.pending).toHaveLength(1);
				expect(second.coverage).toBe("complete");
				expect(second.next_cursor).toBeNull();
				expect(second.skipped_markers).toBe(0);
			} finally {
				removeEvolutionTestRoot(root);
			}
		});

		test("an unreadable marker is skipped without hiding other pending captures", () => {
			const root = fixture();
			try {
				expect(() =>
					saveArtifact(input(root), {
						afterIntent: () => {
							throw new Error("interrupted");
						},
					}),
				).toThrow("interrupted");
				const directory = join(root, ".afol/state/artifact-save-receipts");
				fs.writeFileSync(join(directory, markerName("damaged")), "{");
				fs.writeFileSync(
					join(directory, markerName("mismatched")),
					JSON.stringify({ state: "prepared", request_id: "other" }),
				);
				expect(pendingArtifacts(root)).toMatchObject({
					coverage: "partial",
					skipped_markers: 2,
					next_cursor: null,
					pending: [{ request_id: "one-request" }],
				});
			} finally {
				removeEvolutionTestRoot(root);
			}
		});
	},
);
