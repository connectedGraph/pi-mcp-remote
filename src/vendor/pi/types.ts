/**
 * Local stand-ins for pi's agent-facing tool types.
 *
 * Vendored from pi-coding-agent 1.7.0 (MIT). pi's originals import from
 * `pi-agent-core`/`pi-ai` and carry TUI render metadata; the remote MCP server
 * only needs the execution surface, so the shape is kept and the extras are dropped.
 */
import type { Static, TSchema } from "typebox";

export interface ToolTextContent {
	type: "text";
	text: string;
}

export interface ToolImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export type ToolContent = ToolTextContent | ToolImageContent;

export interface ToolResult {
	content: ToolContent[];
	details?: unknown;
	isError?: boolean;
}

export interface ToolContext {
	cwd: string;
	signal?: AbortSignal;
	onUpdate?: (result: ToolResult) => void;
}

export interface ToolDefinition<S extends TSchema = TSchema> {
	name: string;
	label: string;
	description: string;
	parameters: S;
	execute(
		toolCallId: string,
		params: Static<S>,
		signal?: AbortSignal,
		onUpdate?: (result: ToolResult) => void,
		ctx?: ToolContext,
	): Promise<ToolResult>;
}

/** JSON Schema form sent to MCP clients. */
export interface ToolManifest {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}
