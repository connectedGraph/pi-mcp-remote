import { createWriteStream, type WriteStream } from "node:fs";
import { open, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { BackgroundJobHandle, BackgroundRunner, ShellOperations } from "./vendor/pi/bash.ts";

export type JobStatus = "running" | "exited" | "killed" | "timeout" | "error";

/** Keep the last 50KB in memory for quick status/reporting; the log file keeps everything. */
const TAIL_BYTES = 50 * 1024;
const DEFAULT_MAX_READ_BYTES = 50 * 1024;

export interface JobSnapshot {
	id: string;
	command: string;
	cwd: string;
	pid: number | undefined;
	status: JobStatus;
	exitCode: number | null;
	startedAt: number;
	endedAt: number | undefined;
	outputPath: string;
	totalBytes: number;
	/** Bytes already returned by job_output; advancing this keeps polling cheap. */
	consumedBytes: number;
	tail: string;
	error?: string;
}

class Job {
	readonly id: string;
	readonly command: string;
	readonly cwd: string;
	readonly startedAt = Date.now();
	readonly outputPath: string;
	status: JobStatus = "running";
	exitCode: number | null = null;
	endedAt: number | undefined;
	pid: number | undefined;
	totalBytes = 0;
	consumedBytes = 0;
	error: string | undefined;
	tail = "";
	private stream: WriteStream | undefined;
	private tailBuffer = Buffer.alloc(0);
	private closed = false;

	constructor(options: { id: string; command: string; cwd: string; outputPath: string }) {
		this.id = options.id;
		this.command = options.command;
		this.cwd = options.cwd;
		this.outputPath = options.outputPath;
	}

	openLog(): void {
		this.stream = createWriteStream(this.outputPath, { flags: "a", mode: 0o600 });
		this.stream.on("error", () => {});
	}

	append(data: Buffer): void {
		this.totalBytes += data.length;
		if (this.stream?.writable) this.stream.write(data);
		this.tailBuffer =
			this.tailBuffer.length + data.length > TAIL_BYTES
				? Buffer.concat([this.tailBuffer, data]).subarray(-TAIL_BYTES)
				: Buffer.concat([this.tailBuffer, data]);
		this.tail = this.tailBuffer.toString("utf-8");
	}

	async finish(status: JobStatus, exitCode: number | null, error?: string): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.status = status;
		this.exitCode = exitCode;
		this.endedAt = Date.now();
		this.error = error;
		await new Promise<void>((resolve) => {
			if (!this.stream) return resolve();
			this.stream.end(resolve);
		});
	}

	snapshot(): JobSnapshot {
		return {
			id: this.id,
			command: this.command,
			cwd: this.cwd,
			pid: this.pid,
			status: this.status,
			exitCode: this.exitCode,
			startedAt: this.startedAt,
			endedAt: this.endedAt,
			outputPath: this.outputPath,
			totalBytes: this.totalBytes,
			consumedBytes: this.consumedBytes,
			tail: this.tail,
			error: this.error,
		};
	}
}

export interface JobReadResult {
	snapshot: JobSnapshot;
	output: string;
	/** Offset to pass next time; equals the byte position after the returned output. */
	nextOffset: number;
	moreBytes: number;
}

export class JobManager implements BackgroundRunner {
	private readonly jobs = new Map<string, Job>();
	private readonly operations: ShellOperations;
	private readonly jobDir: string;
	private readonly defaultTimeoutSeconds: number;
	private readonly ttlMinutes: number;
	private cleanupTimer: NodeJS.Timeout | undefined;

	constructor(options: {
		operations: ShellOperations;
		jobDir: string;
		defaultTimeoutSeconds?: number;
		ttlMinutes?: number;
	}) {
		this.operations = options.operations;
		this.jobDir = options.jobDir;
		this.defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? 0;
		this.ttlMinutes = options.ttlMinutes ?? 60;
		this.cleanupTimer = setInterval(() => void this.cleanup(), 5 * 60 * 1000);
		this.cleanupTimer.unref?.();
	}

	async init(): Promise<void> {
		await mkdir(this.jobDir, { recursive: true, mode: 0o700 });
	}

	start(command: string, cwd: string, options?: { timeout?: number }): BackgroundJobHandle {
		if (this.jobs.size > 200) throw new Error("Too many background jobs; kill or wait for some to finish.");
		const id = randomBytes(5).toString("hex");
		const outputPath = join(this.jobDir, `${id}.log`);
		const job = new Job({ id, command, cwd, outputPath });
		job.openLog();
		this.jobs.set(id, job);

		const controller = new AbortController();
		const timeout = options?.timeout ?? (this.defaultTimeoutSeconds > 0 ? this.defaultTimeoutSeconds : undefined);
		void this.operations
			.exec(command, cwd, {
				onData: (data) => job.append(data),
				signal: controller.signal,
				timeout,
			})
			.then(({ exitCode }) => job.finish("exited", exitCode))
			.catch(async (error: unknown) => {
				const message = error instanceof Error ? error.message : String(error);
				if (!controller.signal.aborted && message.startsWith("timeout:")) {
					const seconds = message.split(":")[1];
					await job.finish("timeout", null, `timed out after ${seconds}s`);
				} else if (controller.signal.aborted) {
					await job.finish("killed", null, "killed by job_kill");
				} else {
					await job.finish("error", null, message);
				}
			});

		this.controllerFor.set(id, controller);
		return { id, outputPath };
	}

	private readonly controllerFor = new Map<string, AbortController>();

	get(id: string): JobSnapshot | undefined {
		return this.jobs.get(id)?.snapshot();
	}

	list(): JobSnapshot[] {
		return [...this.jobs.values()].map((job) => job.snapshot());
	}

	async kill(id: string): Promise<JobSnapshot> {
		const job = this.jobs.get(id);
		if (!job) throw new Error(`Unknown job: ${id}`);
		if (job.snapshot().status === "running") {
			this.controllerFor.get(id)?.abort();
			// The exec promise settles on abort; give it a moment to finalize the log.
			await this.waitForEnd(job, 2000);
		}
		return job.snapshot();
	}

	async waitForEnd(job: Job, graceMs: number): Promise<void> {
		if (job.status !== "running") return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, graceMs);
			const tick = setInterval(() => {
				if (job.status !== "running") {
					clearTimeout(timer);
					clearInterval(tick);
					resolve();
				}
			}, 25);
			tick.unref?.();
		});
	}

	async read(id: string, options: { offset?: number; maxBytes?: number; tail?: boolean; waitSeconds?: number } = {}): Promise<JobReadResult> {
		const job = this.jobs.get(id);
		if (!job) throw new Error(`Unknown job: ${id}`);
		if (options.waitSeconds && options.waitSeconds > 0) {
			await this.waitForEnd(job, Math.min(options.waitSeconds, 60) * 1000);
		}
		const snapshot = job.snapshot();
		const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_READ_BYTES);
		if (options.tail) {
			const start = Math.max(0, snapshot.totalBytes - maxBytes);
			const text = await this.readRange(job, start, maxBytes);
			return { snapshot, output: text, nextOffset: snapshot.totalBytes, moreBytes: 0 };
		}
		const offset = Math.max(0, options.offset ?? snapshot.consumedBytes);
		// A just-started job may not have produced anything yet. Give first reads a short
		// window so the model does not have to poll an empty log, but never block long.
		const graceMs = options.waitSeconds === undefined ? 1500 : 0;
		const deadline = Date.now() + graceMs;
		while (job.totalBytes <= offset && job.status === "running" && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		const text = await this.readRange(job, offset, maxBytes);
		const nextOffset = Math.min(offset + Buffer.byteLength(text, "utf-8"), job.totalBytes);
		const moreBytes = Math.max(0, job.totalBytes - nextOffset);
		job.consumedBytes = nextOffset;
		return { snapshot: job.snapshot(), output: text, nextOffset, moreBytes };
	}

	private async readRange(job: Job, offset: number, maxBytes: number): Promise<string> {
		let size = 0;
		try {
			const handle = await open(job.outputPath, "r");
			try {
				size = (await handle.stat()).size;
				const start = Math.min(offset, size);
				const length = Math.min(maxBytes, size - start);
				if (length <= 0) return "";
				const buffer = Buffer.alloc(length);
				await handle.read(buffer, 0, length, start);
				// Avoid cutting a multi-byte character at the read boundary.
				let end = buffer.length;
				while (end > 0 && (buffer[end - 1] & 0xc0) === 0x80) end--;
				return buffer.subarray(0, end).toString("utf-8");
			} finally {
				await handle.close();
			}
		} catch {
			// The log may not be on disk yet; fall back to the in-memory tail.
			return offset >= job.totalBytes - Buffer.byteLength(job.tail, "utf-8") ? job.tail : "";
		}
	}

	async cleanup(): Promise<void> {
		const cutoff = Date.now() - this.ttlMinutes * 60 * 1000;
		for (const [id, job] of this.jobs) {
			const snapshot = job.snapshot();
			if (snapshot.status !== "running" && snapshot.endedAt !== undefined && snapshot.endedAt < cutoff) {
				this.jobs.delete(id);
				this.controllerFor.delete(id);
				await rm(job.outputPath, { force: true }).catch(() => {});
			}
		}
	}

	async shutdown(): Promise<void> {
		if (this.cleanupTimer) clearInterval(this.cleanupTimer);
		for (const [id, controller] of this.controllerFor) {
			if (this.jobs.get(id)?.status === "running") controller.abort();
		}
	}
}
