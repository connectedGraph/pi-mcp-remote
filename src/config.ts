import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
	transport: "stdio" | "http";
	host: string;
	port: number;
	path: string;
	token: string | undefined;
	workspace: string;
	shellPath: string | undefined;
	readonly: boolean;
	syncTimeoutSeconds: number;
	stateDir: string;
	jobDir: string;
	audit: boolean;
	auditPath: string;
	maxBodyBytes: number;
	rateLimitPerSecond: number;
	jobTtlMinutes: number;
	/** Public base URL of this server behind the tunnel, e.g. https://remote.6767.chat */
	publicUrl: string | undefined;
	/** Password for the OAuth authorize page; falls back to the static token. */
	oauthPassword: string | undefined;
	/** Fixed OAuth client for clients without Dynamic Client Registration. */
	oauthClientId: string | undefined;
	oauthClientSecret: string | undefined;
}

function envBool(name: string, fallback: boolean): boolean {
	const value = process.env[name];
	if (value === undefined || value === "") return fallback;
	return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function envInt(name: string, fallback: number): number {
	const value = process.env[name];
	if (value === undefined || value === "") return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(argv: string[] = process.argv.slice(2)): Config {
	const args = new Map<string, string>();
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg.startsWith("--")) {
			const [key, inline] = arg.slice(2).split("=", 2);
			args.set(key, inline ?? argv[++i] ?? "");
		}
	}
	const pick = (key: string, envName: string, fallback: string): string =>
		args.get(key) ?? process.env[envName] ?? fallback;

	const transport = pick("transport", "PI_MCP_TRANSPORT", "http") as "stdio" | "http";
	if (transport !== "stdio" && transport !== "http") {
		throw new Error(`Invalid transport "${transport}": expected stdio or http`);
	}
	const stateDir = pick("state-dir", "PI_MCP_STATE_DIR", join(homedir(), ".local", "state", "pi-mcp-remote"));
	const workspace = pick("workspace", "PI_MCP_WORKSPACE", homedir());
	return {
		transport,
		host: pick("host", "PI_MCP_HOST", "127.0.0.1"),
		port: envInt("PI_MCP_PORT", Number(args.get("port") ?? 8788)),
		path: pick("path", "PI_MCP_PATH", "/mcp"),
		token: process.env.PI_MCP_TOKEN || args.get("token") || undefined,
		workspace,
		shellPath: process.env.PI_MCP_SHELL_PATH || args.get("shell-path") || undefined,
		readonly: envBool("PI_MCP_READONLY", false),
		syncTimeoutSeconds: envInt("PI_MCP_SYNC_TIMEOUT", 120),
		stateDir,
		jobDir: pick("job-dir", "PI_MCP_JOB_DIR", join(stateDir, "jobs")),
		audit: envBool("PI_MCP_AUDIT", true),
		auditPath: pick("audit-path", "PI_MCP_AUDIT_PATH", join(stateDir, "audit.jsonl")),
		maxBodyBytes: envInt("PI_MCP_MAX_BODY_BYTES", 16 * 1024 * 1024),
		rateLimitPerSecond: envInt("PI_MCP_RATE_LIMIT", 20),
		jobTtlMinutes: envInt("PI_MCP_JOB_TTL_MINUTES", 60),
		publicUrl: process.env.PI_MCP_PUBLIC_URL || args.get("public-url") || undefined,
		oauthPassword: process.env.PI_MCP_OAUTH_PASSWORD || undefined,
		oauthClientId: process.env.PI_MCP_OAUTH_CLIENT_ID || undefined,
		oauthClientSecret: process.env.PI_MCP_OAUTH_CLIENT_SECRET || undefined,
	};
}
