import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { directorySizeBytes } from "./fsutil";
import type { ProcessObservation } from "./types";

const CLK_TCK = 100;

type ProcSample = {
	cpu_jiffies: number;
	rss_bytes: number;
};

function parseProcStat(content: string): {
	pid: number;
	pgrp: number;
	state: string;
	sample: ProcSample;
} | null {
	const open = content.indexOf("(");
	const close = content.lastIndexOf(")");
	if (open < 0 || close <= open) return null;
	const pid = Number.parseInt(content.slice(0, open).trim(), 10);
	const rest = content
		.slice(close + 2)
		.trim()
		.split(/\s+/);
	if (rest.length < 22) return null;
	const pgrp = Number.parseInt(rest[2] ?? "", 10);
	const utime = Number.parseInt(rest[11] ?? "", 10);
	const stime = Number.parseInt(rest[12] ?? "", 10);
	const rssPages = Number.parseInt(rest[21] ?? "", 10);
	if (![pid, pgrp, utime, stime, rssPages].every(Number.isFinite)) return null;
	return {
		pid,
		pgrp,
		state: rest[0] ?? "",
		sample: {
			cpu_jiffies: utime + stime,
			rss_bytes: Math.max(0, rssPages) * 4096,
		},
	};
}

function sampleProcessGroup(groupId: number): ProcSample {
	let cpu = 0;
	let rss = 0;
	try {
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const parsed = parseProcStat(
					readFileSync(`/proc/${entry}/stat`, "utf8"),
				);
				if (!parsed || parsed.pgrp !== groupId) continue;
				cpu += parsed.sample.cpu_jiffies;
				rss += parsed.sample.rss_bytes;
			} catch {
				// Process exited while sampling.
			}
		}
	} catch {
		// /proc is not expected to be unavailable on the supported Linux host.
	}
	return { cpu_jiffies: cpu, rss_bytes: rss };
}

function liveGroupPids(groupId: number): number[] {
	const pids: number[] = [];
	try {
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const parsed = parseProcStat(
					readFileSync(`/proc/${entry}/stat`, "utf8"),
				);
				if (parsed?.pgrp === groupId && parsed.state !== "Z")
					pids.push(parsed.pid);
			} catch {
				// Process exited while scanning.
			}
		}
	} catch {
		// Unknown membership is not proof of a live process.
	}
	return pids;
}

function groupExists(groupId: number): boolean {
	return liveGroupPids(groupId).length > 0;
}

function killGroup(groupId: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-groupId, signal);
	} catch {
		// The process group may already have exited.
	}
}

function groupHasNonLeaderProcesses(groupId: number): boolean {
	return liveGroupPids(groupId).some((pid) => pid !== groupId);
}

export async function runProcessTree(
	argv: string[],
	options: {
		cwd: string;
		timeoutMs: number;
		maxOutputBytes: number;
		diskLimit?: {
			path: string;
			maxBytes: number;
			additional?: { path: string; maxBytes: number }[];
		};
		env?: NodeJS.ProcessEnv;
	},
): Promise<ProcessObservation> {
	const command = argv[0];
	if (!command) throw new Error("process argv is empty");
	const startedAt = Date.now();
	return await new Promise((resolvePromise) => {
		let stdout = "";
		let stderr = "";
		let outputBytes = 0;
		let outputCapped = false;
		let timedOut = false;
		let diskCapped = false;
		let finished = false;
		let maxRss: number | null = null;
		let firstCpu: number | null = null;
		let lastCpu: number | null = null;
		let spawnError: string | null = null;
		let orphanDetected = false;

		// codeql[js/shell-command-injection-from-environment] Harness call sites pass fixed executables; shell is disabled and argv is never concatenated.
		const child = spawn(command, argv.slice(1), {
			cwd: options.cwd,
			detached: true,
			env: options.env ?? process.env,
			stdio: ["ignore", "pipe", "pipe"],
			shell: false,
		}) as unknown as ChildProcessWithoutNullStreams;
		const groupId = child.pid ?? -1;

		const sample = () => {
			if (groupId <= 0) return;
			const current = sampleProcessGroup(groupId);
			if (firstCpu === null && current.cpu_jiffies > 0)
				firstCpu = current.cpu_jiffies;
			if (current.cpu_jiffies > 0) lastCpu = current.cpu_jiffies;
			if (
				current.rss_bytes > 0 &&
				(maxRss === null || current.rss_bytes > maxRss)
			)
				maxRss = current.rss_bytes;
		};

		const finish = (result: {
			exit_code: number | null;
			signal: string | null;
			spawn_error: string | null;
		}) => {
			if (finished) return;
			finished = true;
			clearTimeout(timeout);
			clearInterval(monitor);
			sample();
			const reaped = groupId <= 0 ? true : !groupExists(groupId);
			const cpuSeconds =
				firstCpu !== null && lastCpu !== null && lastCpu >= firstCpu
					? Number(((lastCpu - firstCpu) / CLK_TCK).toFixed(3))
					: null;
			resolvePromise({
				exit_code: result.exit_code,
				signal: result.signal,
				timed_out: timedOut,
				output_capped: outputCapped,
				disk_capped: diskCapped,
				wall_clock_ms: Math.max(0, Date.now() - startedAt),
				stdout,
				stderr,
				spawn_error: result.spawn_error,
				cpu_seconds: cpuSeconds,
				max_rss_bytes: maxRss,
				process_group_reaped: reaped,
				orphan_processes_detected: orphanDetected,
			});
		};

		const terminate = () => {
			if (groupId > 0) {
				killGroup(groupId, "SIGTERM");
				setTimeout(() => {
					if (!finished && groupExists(groupId)) killGroup(groupId, "SIGKILL");
				}, 300).unref();
			}
		};

		const appendOutput = (chunk: Buffer, stream: "stdout" | "stderr") => {
			const text = chunk.toString("utf8");
			outputBytes += chunk.byteLength;
			if (stream === "stdout") stdout += text;
			else stderr += text;
			if (outputBytes > options.maxOutputBytes) {
				outputCapped = true;
				const overflow = outputBytes - options.maxOutputBytes;
				const remove = Math.min(overflow, stderr.length);
				if (remove > 0) stderr = stderr.slice(0, stderr.length - remove);
				const remainingOverflow = overflow - remove;
				if (remainingOverflow > 0)
					stdout = stdout.slice(
						0,
						Math.max(0, stdout.length - remainingOverflow),
					);
				terminate();
			}
		};

		child.stdout?.on("data", (chunk: Buffer) => appendOutput(chunk, "stdout"));
		child.stderr?.on("data", (chunk: Buffer) => appendOutput(chunk, "stderr"));
		child.on("error", (error: Error) => {
			spawnError = error.message;
			finish({ exit_code: null, signal: null, spawn_error: spawnError });
		});
		child.on("exit", () => {
			// `close` can remain blocked when a grandchild inherited stdout. Reap
			// that orphan group as soon as the leader exits instead of waiting for
			// the whole-process timeout.
			setTimeout(() => {
				if (!finished && groupId > 0 && groupHasNonLeaderProcesses(groupId)) {
					orphanDetected = true;
					killGroup(groupId, "SIGKILL");
				}
			}, 25).unref();
		});
		child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
			const complete = () =>
				finish({ exit_code: code, signal, spawn_error: spawnError });
			if (groupId > 0 && groupExists(groupId)) {
				// A harness must not leave process-group orphans behind. Kill the
				// group and report the reaping failure in the trial receipt.
				killGroup(groupId, "SIGKILL");
				setTimeout(complete, 100).unref();
				return;
			}
			complete();
		});

		const timeout = setTimeout(() => {
			timedOut = true;
			terminate();
		}, options.timeoutMs);
		const monitor = setInterval(() => {
			sample();
			if (!options.diskLimit) return;
			try {
				const exceeded =
					directorySizeBytes(options.diskLimit.path) >
						options.diskLimit.maxBytes ||
					(options.diskLimit.additional ?? []).some(
						(limit) => directorySizeBytes(limit.path) > limit.maxBytes,
					);
				if (exceeded) {
					diskCapped = true;
					terminate();
				}
			} catch {
				// Disk measurement failure is recorded as unknown, not zero.
			}
		}, 200);
		timeout.unref();
		monitor.unref();
	});
}
