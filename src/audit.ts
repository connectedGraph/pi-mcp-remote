import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export interface AuditEntry {
	ts: string;
	remote: string | null;
	session: string | null;
	tool: string;
	args: string;
	ok: boolean;
	ms: number;
	error?: string;
}

const MAX_ARGS_CHARS = 2000;

function summarize(args: unknown): string {
	let text: string;
	try {
		text = JSON.stringify(args);
	} catch {
		text = String(args);
	}
	return text.length > MAX_ARGS_CHARS ? `${text.slice(0, MAX_ARGS_CHARS)}…[truncated]` : text;
}

/** Append-only JSONL audit trail. Writes are serialized and failures never break a tool call. */
export class AuditLog {
	private readonly path: string;
	private readonly enabled: boolean;
	private queue: Promise<void> = Promise.resolve();

	constructor(path: string, enabled: boolean) {
		this.path = path;
		this.enabled = enabled;
	}

	async init(): Promise<void> {
		if (!this.enabled) return;
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 }).catch(() => {});
	}

	record(entry: Omit<AuditEntry, "ts" | "args"> & { args: unknown }): void {
		if (!this.enabled) return;
		const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry, args: summarize(entry.args) })}\n`;
		this.queue = this.queue
			.then(() => appendFile(this.path, line, { mode: 0o600 }))
			.catch(() => {});
	}

	flush(): Promise<void> {
		return this.queue;
	}
}
