/**
 * Edit tool vendored from pi-coding-agent 1.7.0 `src/core/tools/edit.ts` (MIT).
 * Changes: TUI renderers and AgentTool wrapper dropped; local tool types. The
 * matching core (exact match, unique-match validation, fuzzy fallback, BOM/CRLF
 * preservation, pre-write diff) is pi's, from `edit-diff.ts`.
 */
import { constants } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { Type, type Static } from "typebox";
import { splitBom } from "./text.ts";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	type Edit,
	generateEditDiff,
	normalizeToLF,
} from "./edit-diff.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { resolveToCwd } from "./path-utils.ts";
import type { ToolDefinition, ToolResult } from "./types.ts";

const replaceEditSchema = Type.Object(
	{
		oldText: Type.String({
			description:
				"Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call.",
		}),
		newText: Type.String({ description: "Replacement text for this targeted edit." }),
	},
	{},
);

export const editSchema = Type.Object(
	{
		path: Type.String({ description: "Path to the file to edit (relative to the session workspace or absolute)" }),
		edits: Type.Array(replaceEditSchema, {
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
		}),
	},
	{},
);

export interface EditOperations {
	readFile: (path: string) => Promise<Buffer>;
	writeFile: (path: string, content: string) => Promise<void>;
	access: (path: string) => Promise<void>;
}

const defaultEditOperations: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

function isSingleEditInput(value: unknown): value is { oldText: string; newText: string } {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const edit = value as Record<string, unknown>;
	return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

function prepareEditArguments(input: unknown): unknown {
	if (!input || typeof input !== "object") return input;
	const args = input as Record<string, unknown>;
	if (typeof args.edits === "string") {
		try {
			const parsed = JSON.parse(args.edits);
			if (Array.isArray(parsed)) args.edits = parsed;
			else if (isSingleEditInput(parsed)) args.edits = [parsed];
		} catch {
			// leave it; validation reports the shape problem
		}
	} else if (isSingleEditInput(args.edits)) {
		args.edits = [args.edits];
	}
	if (typeof args.oldText !== "string" || typeof args.newText !== "string") return args;
	const edits = Array.isArray(args.edits) ? [...(args.edits as Edit[])] : [];
	edits.push({ oldText: args.oldText, newText: args.newText } as Edit);
	const { oldText: _oldText, newText: _newText, ...rest } = args;
	return { ...rest, edits };
}

function validateEditInput(input: Static<typeof editSchema>): { path: string; edits: Edit[] } {
	if (!Array.isArray(input.edits) || input.edits.length === 0) {
		throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
	}
	return { path: input.path, edits: input.edits as unknown as Edit[] };
}

export function createEditToolDefinition(sessionCwd: string, options?: { operations?: EditOperations }): ToolDefinition<typeof editSchema> {
	const ops = options?.operations ?? defaultEditOperations;
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit one file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. Merge nearby changes into one edit instead of emitting overlapping edits; do not include large unchanged regions just to connect distant changes.",
		parameters: editSchema,
		async execute(
			_toolCallId: string,
			input: Static<typeof editSchema>,
			signal?: AbortSignal,
			_onUpdate?: unknown,
			ctx?: { cwd: string },
		): Promise<ToolResult> {
			const prepared = prepareEditArguments(input) as Static<typeof editSchema>;
			const { path, edits: rawEdits } = validateEditInput(prepared);
			const edits = rawEdits as unknown as Array<{ oldText: string; newText: string }>;
			const absolutePath = resolveToCwd(path, ctx?.cwd ?? sessionCwd);
			return withFileMutationQueue(absolutePath, async () => {
				const throwIfAborted = () => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};
				throwIfAborted();
				try {
					await ops.access(absolutePath);
				} catch (error) {
					throwIfAborted();
					const errorMessage = error instanceof Error && "code" in error ? `Error code: ${(error as { code: string }).code}` : String(error);
					throw new Error(`Could not edit file: ${path}. ${errorMessage}.`);
				}
				throwIfAborted();
				const buffer = await ops.readFile(absolutePath);
				const rawContent = buffer.toString("utf-8");
				throwIfAborted();
				const { bom, text: content } = splitBom(rawContent);
				const normalizedContent = normalizeToLF(content);
				const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(normalizedContent, edits as never, path);
				const editDiff = generateEditDiff(path, baseContent, newContent, replacements);
				throwIfAborted();
				const finalContent = bom + (content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
				await ops.writeFile(absolutePath, finalContent);
				throwIfAborted();
				return {
					content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${path}.` }],
					details: editDiff,
				};
			});
		},
	};
}
