import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const projectRoot = new URL("..", import.meta.url).pathname;

function cleanEnv(extra: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	return { ...env, ...extra };
}

test("stdio MCP server lists tools and runs bash", async () => {
	const stateDir = await mkdtemp(join(tmpdir(), "pi-mcp-e2e-"));
	const transport = new StdioClientTransport({
		command: "node",
		args: ["--import", "tsx", join(projectRoot, "src/index.ts")],
		cwd: projectRoot,
		env: cleanEnv({ PI_MCP_TRANSPORT: "stdio", PI_MCP_STATE_DIR: stateDir, PI_MCP_AUDIT: "0" }),
		stderr: "pipe",
	});
	const client = new Client({ name: "e2e", version: "1.0.0" });
	await client.connect(transport);
	try {
		const { tools } = await client.listTools();
		const names = tools.map((tool) => tool.name).sort();
		assert.deepEqual(names, ["bash", "edit", "job_kill", "job_list", "job_output", "read", "write"]);
		const bash = tools.find((tool) => tool.name === "bash");
		assert.ok(bash?.inputSchema.properties?.command);

		const result = await client.callTool({ name: "bash", arguments: { command: "echo hello-from-mcp" } });
		const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
		assert.match(text, /hello-from-mcp/);
		assert.notEqual(result.isError, true);
	} finally {
		await client.close();
	}
});

test("background job is reachable through the MCP tool surface", async () => {
	const stateDir = await mkdtemp(join(tmpdir(), "pi-mcp-e2e-"));
	const transport = new StdioClientTransport({
		command: "node",
		args: ["--import", "tsx", join(projectRoot, "src/index.ts")],
		cwd: projectRoot,
		env: cleanEnv({ PI_MCP_TRANSPORT: "stdio", PI_MCP_STATE_DIR: stateDir, PI_MCP_AUDIT: "0" }),
		stderr: "pipe",
	});
	const client = new Client({ name: "e2e", version: "1.0.0" });
	await client.connect(transport);
	try {
		const started = await client.callTool({
			name: "bash",
			arguments: { command: "for i in 1 2 3; do echo tick$i; sleep 0.2; done", background: true },
		});
		const startedText = (started.content as Array<{ text?: string }>)[0]?.text ?? "";
		const jobId = startedText.match(/background job (\w+)/)?.[1];
		assert.ok(jobId, startedText);

		const output = await client.callTool({ name: "job_output", arguments: { job_id: jobId, wait_seconds: 5 } });
		const text = (output.content as Array<{ text?: string }>)[0]?.text ?? "";
		assert.match(text, /tick1/);
		assert.match(text, /status exited/);

		const list = await client.callTool({ name: "job_list", arguments: {} });
		assert.match((list.content as Array<{ text?: string }>)[0]?.text ?? "", new RegExp(jobId));
	} finally {
		await client.close();
	}
});
