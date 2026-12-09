/**
 * Shell tool vendored from pi-coding-agent 1.7.0 `src/core/tools/bash.ts` (MIT).
 *
 * The execution core (detached process group, idle-aware wait, tail truncation,
 * full-output temp file, timeout as process-group kill) is pi's. Changes:
 *   - pi's TUI renderers, `wrapToolDefinition`, and AgentTool types are dropped.
 *   - `cwd` accepts a path relative to the session cwd.
 *   - `background: true` hands the command to a BackgroundRunner and returns a job id.
 *   - A default sync timeout exists (pi has none) because MCP clients time out.
 *   - Environment is built by our `getShellEnv()`.
 */
import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { spawn } from "node:child_process";
import { Type, type Static } from "typebox";
import { waitForChildProcess } from "./child-process.ts";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "./shell.ts";
import { OutputAccumulator } from "./output-accumulator.ts";
import { resolvePath } from "./paths.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize } from "./truncate.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
/** Sync calls must finish before typical MCP client timeouts; longer work belongs in a background job. */
const DEFAULT_SYNC_TIMEOUT_SECONDS = 120;
const MAX_SYNC_TIMEOUT_SECONDS = 600;

export function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid timeout: must be a finite number of seconds");
	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
	return timeoutMs;
}

export const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute (run with bash -c)" }),
	cwd: Type.Optional(
		Type.String({ description: "Working directory, relative to the session's workspace or absolute. Defaults to the session workspace." }),
	),
	timeout: Type.Optional(
		Type.Number({
			description: `Timeout in seconds. Sync calls default to ${DEFAULT_SYNC_TIMEOUT_SECONDS}s and accept at most ${MAX_SYNC_TIMEOUT_SECONDS}s; longer commands should use background:true.`,
		}),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"Run detached and return a job id immediately. Use job_output to read progress, job_kill to stop it. Preferred for builds, downloads, tests, servers, anything over ~1 minute.",
		}),
	),
});

export interface ShellOperations {
	exec(
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	): Promise<{ exitCode: number }>;
}

export interface BackgroundJobHandle {
	id: string;
	pid?: number;
	outputPath: string;
}

export interface BackgroundRunner {
	start(command: string, cwd: string, options?: { timeout?: number }): BackgroundJobHandle;
}

/** Timeout of the local shell backend; message keeps the `timeout:<seconds>` form. */
class ShellTimeoutError extends Error {
	shellExit?: { exitCode: number; afterSeconds: number };
	constructor(timeout: number, shellExit?: { exitCode: number; afterSeconds: number }) {
		super(`timeout:${timeout}`);
		this.shellExit = shellExit;
	}
}

/** Shared process execution used by the built-in shell tools. */
export function createLocalShellOperations(shellName: string, resolveShellConfig: () => ReturnType<typeof getShellConfig>): ShellOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) throw new Error("aborted");
			const shellConfig = resolveShellConfig();
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
			}
			const commandFromStdin = shellConfig.commandTransport === "stdin";
			const child = spawn(
				shellConfig.shell,
				commandFromStdin ? shellConfig.args : [...shellConfig.args, command],
				{
					cwd,
					detached: process.platform !== "win32",
					env: env ?? getShellEnv(),
					stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
					windowsHide: true,
				},
			);
			if (commandFromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(command);
			}
			if (child.pid) trackDetachedChildPid(child.pid);

			const startedAt = performance.now();
			let shellExitedAfterMs: number | undefined;
			child.once("exit", () => {
				shellExitedAfterMs = performance.now() - startedAt;
			});

			let timedOut = false;
			let exitedBeforeDeadlineAfterMs: number | undefined;
			let timeoutHandle: NodeJS.Timeout | undefined;
			const onAbort = () => {
				if (child.pid) killProcessTree(child.pid);
			};
			try {
				if (timeoutMs !== undefined) {
					timeoutHandle = setTimeout(() => {
						timedOut = true;
						exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
						// On Unix the group kill also reaches descendants holding the pipes.
						if (child.pid) killProcessTree(child.pid);
					}, timeoutMs);
				}
				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				const exitCode = await waitForChildProcess(child);
				if (signal?.aborted) throw new Error("aborted");
				const signalCode = child.signalCode;
				const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
				if (timedOut) {
					throw new ShellTimeoutError(
						timeout ?? 0,
						exitedBeforeDeadlineAfterMs !== undefined
							? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
							: undefined,
					);
				}
				return { exitCode: resolvedExitCode };
			} finally {
				if (child.pid) untrackDetachedChildPid(child.pid);
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
			}
		},
	};
}

export function createLocalBashOperations(options?: { shellPath?: string }): ShellOperations {
	return createLocalShellOperations("bash", () => getShellConfig(options?.shellPath));
}

export interface BashToolOptions {
	operations?: ShellOperations;
	shellPath?: string;
	commandPrefix?: string;
	defaultTimeoutSeconds?: number;
	background?: BackgroundRunner;
	/** Resolve the effective cwd; tools pass paths relative to the session workspace. */
	resolveCwd?: (cwd: string | undefined, sessionCwd: string) => string;
}

export function createBashToolDefinition(sessionCwd: string, options?: BashToolOptions): ToolDefinition<typeof bashSchema> {
	const ops = options?.operations ?? createLocalBashOperations({ shellPath: options?.shellPath });
	const commandPrefix = options?.commandPrefix;
	const background = options?.background;
	const defaultTimeoutSeconds = options?.defaultTimeoutSeconds ?? DEFAULT_SYNC_TIMEOUT_SECONDS;
	const resolveCwd =
		options?.resolveCwd ?? ((cwd: string | undefined, base: string) => (cwd ? resolvePath(cwd, base) : base));

	return {
		name: "bash",
		label: "bash",
		description:
			`Execute a bash command. Returns combined stdout and stderr, truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever comes first); when truncated, the full output is saved to a file and its path is returned. ` +
			`Sync calls default to a ${defaultTimeoutSeconds}s timeout (max ${MAX_SYNC_TIMEOUT_SECONDS}s). For longer work, or servers and watchers, pass background:true, then use job_output/job_kill.`,
		parameters: bashSchema,
		async execute(
			_toolCallId: string,
			{ command, cwd, timeout, background: runInBackground }: Static<typeof bashSchema>,
			signal?: AbortSignal,
			_onUpdate?: unknown,
			ctx?: { cwd: string },
		): Promise<ToolResult> {
			const effectiveCwd = resolveCwd(cwd, ctx?.cwd ?? sessionCwd);
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			if (runInBackground) {
				if (!background) throw new Error("Background execution is not configured on this server.");
				const job = background.start(resolvedCommand, effectiveCwd, { timeout });
				return {
					content: [
						{
							type: "text",
							text:
								`Started background job ${job.id}${job.pid ? ` (pid ${job.pid})` : ""} in ${effectiveCwd}.\n` +
								`Full output: ${job.outputPath}\n` +
								`Read progress with job_output {"job_id":"${job.id}"}; stop it with job_kill {"job_id":"${job.id}"}.`,
						},
					],
					details: { job_id: job.id, pid: job.pid, output_path: job.outputPath },
				};
			}

			const syncTimeout = timeout ?? defaultTimeoutSeconds;
			if (syncTimeout > MAX_SYNC_TIMEOUT_SECONDS) {
				throw new Error(
					`Timeout ${syncTimeout}s exceeds the sync maximum of ${MAX_SYNC_TIMEOUT_SECONDS}s. Use background:true for long-running commands.`,
				);
			}

			const output = new OutputAccumulator({ tempFilePrefix: "pi-mcp-bash" });
			const handleData = (data: Buffer) => output.append(data);
			let acceptingOutput = true;
			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				await output.closeTempFile();
				return output.snapshot({ persistIfTruncated: true });
			};
			const formatOutput = (snapshot: ReturnType<OutputAccumulator["snapshot"]>, emptyText = "(no output)") => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				if (truncation.truncated) {
					const file = snapshot.fullOutputFile;
					const fullOutput =
						file?.kind === "failed" ? `Could not save the full output: ${file.error}` : `Full output: ${file?.path}`;
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
					}
				}
				return text;
			};
			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;

			try {
				let exitCode: number;
				try {
					const result = await ops.exec(resolvedCommand, effectiveCwd, {
						onData: (data) => {
							if (acceptingOutput) handleData(data);
						},
						signal,
						timeout: syncTimeout,
						env: getShellEnv(),
					});
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const text = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						let status = `Command timed out after ${timeoutSecs} seconds`;
						if (err instanceof ShellTimeoutError && err.shellExit) {
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						throw new Error(appendStatus(text, status));
					}
					throw err;
				}
				const snapshot = await finishOutput();
				const text = formatOutput(snapshot);
				if (exitCode !== 0) {
					return {
						content: [{ type: "text", text: appendStatus(text, `Command exited with code ${exitCode}`) }],
						isError: true,
					};
				}
				return { content: [{ type: "text", text }] };
			} finally {
				acceptingOutput = false;
			}
		},
	};
}
