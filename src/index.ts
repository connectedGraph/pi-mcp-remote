import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuditLog } from "./audit.ts";
import { loadConfig } from "./config.ts";
import { startHttpServer } from "./http.ts";
import { JobManager } from "./jobs.ts";
import { createMcpServer } from "./server.ts";
import { createLocalBashOperations } from "./vendor/pi/bash.ts";
import { killTrackedDetachedChildren } from "./vendor/pi/shell.ts";

async function main(): Promise<void> {
	const config = loadConfig();
	const jobs = new JobManager({
		operations: createLocalBashOperations({ shellPath: config.shellPath }),
		jobDir: config.jobDir,
		ttlMinutes: config.jobTtlMinutes,
	});
	await jobs.init();
	const audit = new AuditLog(config.auditPath, config.audit);
	await audit.init();

	let closeHttp: (() => Promise<void>) | undefined;

	const shutdown = async (signal: string) => {
		process.stderr.write(`pi-mcp-remote: ${signal}, shutting down\n`);
		await closeHttp?.().catch(() => {});
		await jobs.shutdown().catch(() => {});
		await audit.flush().catch(() => {});
		killTrackedDetachedChildren();
		process.exit(0);
	};
	process.once("SIGINT", () => void shutdown("SIGINT"));
	process.once("SIGTERM", () => void shutdown("SIGTERM"));

	if (config.transport === "stdio") {
		const server = createMcpServer({
			config,
			jobs,
			audit,
			session: { workspace: config.workspace, sessionId: "stdio", remote: "stdio" },
		});
		await server.connect(new StdioServerTransport());
		process.stderr.write(`pi-mcp-remote: stdio, workspace=${config.workspace}\n`);
		return;
	}

	if (!config.token) {
		process.stderr.write("pi-mcp-remote: PI_MCP_TOKEN is required for http transport\n");
		process.exit(1);
	}
	const handle = await startHttpServer(config, jobs, audit);
	closeHttp = handle.close;
	process.stderr.write(
		`pi-mcp-remote: listening on http://${config.host}:${config.port}${config.path} (workspace=${config.workspace}${config.readonly ? ", readonly" : ""})\n`,
	);
}

main().catch((error) => {
	process.stderr.write(`pi-mcp-remote: fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
	process.exit(1);
});
