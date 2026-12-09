/**
 * Write tool vendored from pi-coding-agent 1.7.0 `src/core/tools/write.ts` (MIT).
 * Changes: TUI renderers and AgentTool wrapper dropped; local tool types.
 */
import { mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Type, type Static } from "typebox";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

export const writeSchema = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative to the session workspace or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

export interface WriteOperations {
	writeFile: (path: string, content: string) => Promise<void>;
	mkdir: (dir: string) => Promise<void>;
}

const defaultWriteOperations: WriteOperations = {
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	mkdir: (dir) => fsMkdir(dir, { recursive: true }).then(() => {}),
};

export function createWriteToolDefinition(sessionCwd: string, options?: { operations?: WriteOperations }): ToolDefinition<typeof writeSchema> {
	const ops = options?.operations ?? defaultWriteOperations;
	return {
		name: "write",
		label: "write",
		description:
			"Write content to a file. Creates the file if it does not exist, overwrites if it does. Automatically creates parent directories.",
		parameters: writeSchema,
		async execute(
			_toolCallId: string,
			{ path, content }: Static<typeof writeSchema>,
			signal?: AbortSignal,
			_onUpdate?: unknown,
			ctx?: { cwd: string },
		): Promise<ToolResult> {
			const absolutePath = resolveToCwd(path, ctx?.cwd ?? sessionCwd);
			const dir = dirname(absolutePath);
			return withFileMutationQueue(absolutePath, async () => {
				const throwIfAborted = () => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};
				throwIfAborted();
				await ops.mkdir(dir);
				throwIfAborted();
				await ops.writeFile(absolutePath, content);
				throwIfAborted();
				return { content: [{ type: "text", text: `Successfully wrote to ${path}` }] };
			});
		},
	};
}
