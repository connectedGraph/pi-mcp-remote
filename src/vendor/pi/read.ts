/**
 * Read tool vendored from pi-coding-agent 1.7.0 `src/core/tools/read.ts` (MIT).
 *
 * Text reading (streamed line selection, head truncation, continuation hints) is pi's.
 * Changes:
 *   - pi's image pipeline (photon wasm resize worker) is replaced by a bounded
 *     base64 pass-through: MCP clients accept image blocks, and a server-side
 *     resize would need a 300KB wasm dependency for little gain.
 *   - TUI renderers, `wrapToolDefinition`, and model input-limit metadata are dropped.
 */
import { constants } from "node:fs";
import { access as fsAccess, open as fsOpen, readFile as fsReadFile } from "node:fs/promises";
import { Type, type Static } from "typebox";
import { TextDecoder } from "node:util";
import { detectSupportedImageMimeTypeFromFile } from "./mime.ts";
import { resolveReadPathAsync } from "./path-utils.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead, type TruncationResult } from "./truncate.ts";
import type { ToolDefinition, ToolImageContent, ToolResult, ToolTextContent } from "./types.ts";

export const readSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative to the session workspace or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

/** Images above this size are not inlined; the model is told to inspect them another way. */
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

export interface ReadOperations {
	readFile: (absolutePath: string) => Promise<Buffer>;
	access: (absolutePath: string) => Promise<void>;
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	createReadStream?: (absolutePath: string, options: { signal?: AbortSignal }) => AsyncIterable<Uint8Array>;
}

const defaultReadOperations: ReadOperations = {
	readFile: (path) => fsReadFile(path),
	createReadStream: readLocalFileChunks,
	access: (path) => fsAccess(path, constants.R_OK),
	detectImageMimeType: detectSupportedImageMimeTypeFromFile,
};

async function* readLocalFileChunks(path: string): AsyncIterable<Uint8Array> {
	const handle = await fsOpen(path, "r");
	try {
		const stats = await handle.stat();
		const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
		yield* handle.createReadStream({ end, autoClose: false });
	} finally {
		await handle.close();
	}
}

export interface ReadToolOptions {
	operations?: ReadOperations;
}

interface SelectedLines {
	totalFileLines: number;
	truncation: TruncationResult;
	firstLineBytes: number;
}

function isStreamableRange(offset: number | undefined, limit: number | undefined): boolean {
	return (
		(offset === undefined || Number.isInteger(offset)) &&
		(limit === undefined || (Number.isInteger(limit) && limit >= 0))
	);
}

function selectLinesFromBuffer(buffer: Buffer, startLine: number, limit: number | undefined): SelectedLines {
	const allLines = buffer.toString("utf-8").split("\n");
	const endLine = limit === undefined ? undefined : Math.min(startLine + limit, allLines.length);
	const truncation = truncateHead(allLines.slice(startLine, endLine).join("\n"));
	const firstLineBytes = truncation.firstLineExceedsLimit ? Buffer.byteLength(allLines[startLine], "utf-8") : 0;
	return { totalFileLines: allLines.length, truncation, firstLineBytes };
}

/**
 * Select lines from a file read in chunks. Only lines truncateHead can show are stored;
 * the rest are counted, so memory does not grow with the file.
 */
async function selectLinesFromStream(
	chunks: AsyncIterable<Uint8Array>,
	startLine: number,
	limit: number | undefined,
	signal: AbortSignal | undefined,
): Promise<SelectedLines> {
	const endLine = limit === undefined ? Number.POSITIVE_INFINITY : startLine + limit;
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	const storedLines: string[] = [];
	let storedBytes = 0;
	let storedPastCaps = false;
	let line = 0;
	let selectedLines = 0;
	let selectedBytes = 0;
	let firstLineBytes = 0;
	let lastLineEmpty = true;
	let pieces: string[] | undefined = [];
	let lineBytes = 0;
	let lineHasText = false;

	const appendToLine = (text: string, start: number, end: number) => {
		lineHasText = true;
		if (!pieces) return;
		const piece = text.slice(start, end);
		if (lineBytes <= DEFAULT_MAX_BYTES) pieces.push(piece);
		lineBytes += Buffer.byteLength(piece, "utf-8");
	};
	const finishLine = () => {
		if (pieces) {
			if (selectedLines === 0) firstLineBytes = lineBytes;
			if (storedLines.length > DEFAULT_MAX_LINES || storedBytes > DEFAULT_MAX_BYTES) storedPastCaps = true;
			const text = pieces.join("");
			storedBytes += Buffer.byteLength(text, "utf-8") + (storedLines.length > 0 ? 1 : 0);
			storedLines.push(text);
		}
		selectedLines++;
		lastLineEmpty = !lineHasText;
		pieces = storedPastCaps ? undefined : [];
		lineBytes = 0;
		lineHasText = false;
	};
	const select = (text: string) => {
		let position = 0;
		let selectionStart = -1;
		while (true) {
			const selected = line >= startLine && line < endLine;
			if (selected && selectionStart === -1) selectionStart = position;
			const newline = text.indexOf("\n", position);
			const end = newline === -1 ? text.length : newline;
			if (selected && end > position) appendToLine(text, position, end);
			if (newline === -1) break;
			if (selected) {
				finishLine();
				if (line + 1 === endLine) {
					selectedBytes += Buffer.byteLength(text.slice(selectionStart, newline), "utf-8");
					selectionStart = -1;
				}
			}
			line++;
			position = newline + 1;
		}
		if (selectionStart !== -1) selectedBytes += Buffer.byteLength(text.slice(selectionStart), "utf-8");
	};

	for await (const chunk of chunks) {
		if (signal?.aborted) throw new Error("Operation aborted");
		select(decoder.decode(chunk, { stream: true }));
	}
	select(decoder.decode());
	if (line >= startLine && line < endLine) finishLine();
	const truncation: TruncationResult = {
		...truncateHead(storedLines.join("\n")),
		totalLines: selectedBytes === 0 ? 0 : selectedLines - (lastLineEmpty ? 1 : 0),
		totalBytes: selectedBytes,
	};
	return { totalFileLines: line + 1, truncation, firstLineBytes };
}

async function readImage(path: string, mimeType: string, ops: ReadOperations): Promise<ToolResult> {
	const buffer = await ops.readFile(path);
	if (buffer.byteLength > MAX_INLINE_IMAGE_BYTES) {
		return {
			content: [
				{
					type: "text",
					text: `Image is ${formatSize(buffer.byteLength)}, above the ${formatSize(MAX_INLINE_IMAGE_BYTES)} inline limit. Convert or downscale it first, e.g. with ImageMagick: convert "${path}" -resize 1600x1600\\> /tmp/small.png`,
				},
			],
		};
	}
	const image: ToolImageContent = { type: "image", data: buffer.toString("base64"), mimeType };
	const note: ToolTextContent = { type: "text", text: `Read image file [${mimeType}]` };
	return { content: [note, image] };
}

export function createReadToolDefinition(sessionCwd: string, options?: ReadToolOptions): ToolDefinition<typeof readSchema> {
	const ops = options?.operations ?? defaultReadOperations;
	return {
		name: "read",
		label: "read",
		description:
			`Read a file. Text output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever comes first); use offset/limit for large files. Images (jpg, png, gif, webp, bmp) are returned as attachments.`,
		parameters: readSchema,
		async execute(
			_toolCallId: string,
			{ path, offset, limit }: Static<typeof readSchema>,
			signal?: AbortSignal,
			_onUpdate?: unknown,
			ctx?: { cwd: string },
		): Promise<ToolResult> {
			const effectiveCwd = ctx?.cwd ?? sessionCwd;
			if (signal?.aborted) throw new Error("Operation aborted");
			const absolutePath = await resolveReadPathAsync(path, effectiveCwd);
			await ops.access(absolutePath);
			const mimeType = ops.detectImageMimeType ? await ops.detectImageMimeType(absolutePath) : undefined;
			if (mimeType) return readImage(absolutePath, mimeType, ops);

			const startLine = offset ? Math.max(0, offset - 1) : 0;
			const startLineDisplay = startLine + 1;
			const { totalFileLines, truncation, firstLineBytes } =
				ops.createReadStream && isStreamableRange(offset, limit)
					? await selectLinesFromStream(ops.createReadStream(absolutePath, { signal }), startLine, limit, signal)
					: selectLinesFromBuffer(await ops.readFile(absolutePath), startLine, limit);
			if (signal?.aborted) throw new Error("Operation aborted");
			if (startLine >= totalFileLines) {
				throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
			}
			const userLimitedLines = limit === undefined ? undefined : Math.min(startLine + limit, totalFileLines) - startLine;
			let outputText: string;
			if (truncation.firstLineExceedsLimit) {
				const firstLineSize = formatSize(firstLineBytes);
				outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;
			} else if (truncation.truncated) {
				const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
				const nextOffset = endLineDisplay + 1;
				outputText = truncation.content;
				if (truncation.truncatedBy === "lines") {
					outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
				} else {
					outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
				}
			} else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
				const remaining = totalFileLines - (startLine + userLimitedLines);
				const nextOffset = startLine + userLimitedLines + 1;
				outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
			} else {
				outputText = truncation.content;
			}
			return { content: [{ type: "text", text: outputText || "(empty file)" }] };
		},
	};
}
