import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { createBashToolDefinition, createLocalBashOperations, type BackgroundRunner } from "./vendor/pi/bash.ts";
import { createEditToolDefinition } from "./vendor/pi/edit.ts";
import { createReadToolDefinition } from "./vendor/pi/read.ts";
import { createWriteToolDefinition } from "./vendor/pi/write.ts";
import { sanitizeBinaryOutput } from "./vendor/pi/shell.ts";
import type { ToolDefinition } from "./vendor/pi/types.ts";
import type { AuditLog } from "./audit.ts";
import type { Config } from "./config.ts";
import type { JobManager } from "./jobs.ts";

export interface SessionContext {
	workspace: string;
	sessionId: string | null;
	remote: string | null;
}

export interface ServerDeps {
	config: Config;
	jobs: JobManager;
	audit: AuditLog;
	session: SessionContext;
}

const jobOutputSchema = Type.Object({
	job_id: Type.String({ description: "Job id returned by bash with background:true" }),
	wait_seconds: Type.Optional(Type.Number({ description: "Wait up to this many seconds for the job to end (max 60) before returning" })),
	offset: Type.Optional(Type.Number({ description: "Byte offset to read from. Defaults to the point after the previous job_output call." })),
	max_bytes: Type.Optional(Type.Number({ description: "Maximum bytes to return (default 50KB)" })),
	tail: Type.Optional(Type.Boolean({ description: "Return the last max_bytes of output instead of the unread part" })),
});

const jobIdSchema = Type.Object({
	job_id: Type.String({ description: "Job id" }),
});

const jobListSchema = Type.Object({});

function toManifest(def: ToolDefinition<any>) {
	const schema = JSON.parse(JSON.stringify(def.parameters)) as Record<string, unknown>;
	delete schema.$schema;
	return { name: def.name, description: def.description, inputSchema: schema };
}

function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m${seconds % 60}s`;
}

function jobStatusLine(snapshot: ReturnType<JobManager["get"]> & object): string {
	const parts = [`status ${snapshot.status}`];
	if (snapshot.exitCode !== null) parts.push(`exit code ${snapshot.exitCode}`);
	if (snapshot.pid) parts.push(`pid ${snapshot.pid}`);
	parts.push(`started ${formatDuration(Date.now() - snapshot.startedAt)} ago`);
	if (snapshot.endedAt) parts.push(`ran ${formatDuration(snapshot.endedAt - snapshot.startedAt)}`);
	parts.push(`${snapshot.totalBytes} bytes total`);
	if (snapshot.error) parts.push(snapshot.error);
	return parts.join(", ");
}

export function createMcpServer(deps: ServerDeps): Server {
	const { config, jobs, audit, session } = deps;
	const shellOps = createLocalBashOperations({ shellPath: config.shellPath });
	const background: BackgroundRunner = jobs;

	const bash = createBashToolDefinition(config.workspace, {
		operations: shellOps,
		shellPath: config.shellPath,
		defaultTimeoutSeconds: config.syncTimeoutSeconds,
		background,
	});
	const read = createReadToolDefinition(config.workspace);
	const write = createWriteToolDefinition(config.workspace);
	const edit = createEditToolDefinition(config.workspace);

	const tools: ToolDefinition<any>[] = config.readonly ? [read] : [bash, read, write, edit];

	const server = new Server(
		{ name: "pi-mcp-remote", version: "0.1.0" },
		{
			capabilities: { tools: {} },
			instructions:
				`This server executes commands and edits files on a remote machine. ` +
				`Relative paths resolve against the workspace root: ${config.workspace}. ` +
				`bash runs with a ${config.syncTimeoutSeconds}s default timeout; use background:true for anything longer ` +
				`and poll with job_output. Output is truncated to the last 2000 lines or 50KB, with the full output saved to a file. ` +
				(config.readonly ? `This server is read-only: write/edit/bash are disabled.` : ``),
		},
	);

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		const manifests = tools.map(toManifest);
		manifests.push(
			{
				name: "job_output",
				description:
					"Read output from a background job. Returns the unread part by default (bounded to 50KB), with status and exit code. Pass wait_seconds to block briefly for completion.",
				inputSchema: JSON.parse(JSON.stringify(jobOutputSchema)),
			},
			{
				name: "job_list",
				description: "List background jobs: id, status, exit code, command, age.",
				inputSchema: JSON.parse(JSON.stringify(jobListSchema)),
			},
			{
				name: "job_kill",
				description: "Kill a background job and its whole process tree.",
				inputSchema: JSON.parse(JSON.stringify(jobIdSchema)),
			},
		);
		return { tools: manifests };
	});

	const runTool = async (
		name: string,
		args: Record<string, unknown>,
		exec: () => Promise<CallToolResult>,
	): Promise<CallToolResult> => {
		const startedAt = Date.now();
		try {
			const result = await exec();
			audit.record({
				remote: session.remote,
				session: session.sessionId,
				tool: name,
				args,
				ok: !result.isError,
				ms: Date.now() - startedAt,
			});
			return {
				...result,
				content: result.content.map((block) =>
					block.type === "text" ? { type: "text", text: sanitizeBinaryOutput(block.text) } : block,
				),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			audit.record({
				remote: session.remote,
				session: session.sessionId,
				tool: name,
				args,
				ok: false,
				ms: Date.now() - startedAt,
				error: message,
			});
			return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
		}
	};

	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const { name, arguments: rawArgs } = request.params;
		const args = (rawArgs ?? {}) as Record<string, unknown>;

		if (name === "job_output") {
			return runTool(name, args, async () => {
				const parsed = args as { job_id?: string; wait_seconds?: number; offset?: number; max_bytes?: number; tail?: boolean };
				if (!parsed.job_id) throw new Error("job_id is required");
				const result = await jobs.read(parsed.job_id, {
					waitSeconds: parsed.wait_seconds,
					offset: parsed.offset,
					maxBytes: parsed.max_bytes,
					tail: parsed.tail,
				});
				const lines = [`Job ${result.snapshot.id}: ${jobStatusLine(result.snapshot)}`, `Full output: ${result.snapshot.outputPath}`];
				if (result.output) lines.push("", result.output);
				else lines.push("", result.snapshot.status === "running" ? "(no new output yet)" : "(no new output)");
				if (result.moreBytes > 0) {
					lines.push("", `[${result.moreBytes} bytes unread; call job_output again with {"job_id":"${result.snapshot.id}","offset":${result.nextOffset}} to continue]`);
				} else if (result.snapshot.status === "running") {
					lines.push("", `[job still running; call job_output again with {"job_id":"${result.snapshot.id}","offset":${result.nextOffset}}]`);
				}
				return { content: [{ type: "text", text: lines.join("\n") }], isError: result.snapshot.status === "error" };
			});
		}

		if (name === "job_list") {
			return runTool(name, args, async () => {
				const list = jobs.list();
				if (list.length === 0) return { content: [{ type: "text", text: "No background jobs." }] };
				const text = list
					.sort((a, b) => b.startedAt - a.startedAt)
					.map((job) => `${job.id}  ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ""}  ${formatDuration(Date.now() - job.startedAt)}  ${job.command.split("\n")[0].slice(0, 120)}`)
					.join("\n");
				return { content: [{ type: "text", text: `Background jobs:\n${text}` }] };
			});
		}

		if (name === "job_kill") {
			return runTool(name, args, async () => {
				const parsed = args as { job_id?: string };
				if (!parsed.job_id) throw new Error("job_id is required");
				const snapshot = await jobs.kill(parsed.job_id);
				return {
					content: [
						{
							type: "text",
							text: `Job ${snapshot.id}: ${jobStatusLine(snapshot)}`,
						},
					],
				};
			});
		}

		const tool = tools.find((candidate) => candidate.name === name);
		if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };

		return runTool(name, args, async () => {
			const result = await tool.execute(name, args, undefined, undefined, { cwd: session.workspace });
			return {
				content: result.content as CallToolResult["content"],
				isError: result.isError,
			};
		});
	});

	return server;
}
