import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuditLog } from "./audit.ts";
import type { Config } from "./config.ts";
import type { JobManager } from "./jobs.ts";
import { OAuthServer } from "./oauth.ts";
import { createMcpServer } from "./server.ts";

interface SessionEntry {
	transport: StreamableHTTPServerTransport;
	createdAt: number;
}

function digest(value: string): Buffer {
	return createHash("sha256").update(value).digest();
}

/** Constant-time token check; hashing first makes the comparison length-independent. */
function tokenMatches(expected: string, provided: string | undefined): boolean {
	if (!provided) return false;
	return timingSafeEqual(digest(expected), digest(provided));
}

function remoteOf(req: IncomingMessage): string {
	const forwarded = req.headers["x-forwarded-for"];
	if (typeof forwarded === "string" && forwarded.length > 0) return forwarded.split(",")[0].trim();
	return req.socket.remoteAddress ?? "unknown";
}

async function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > limit) {
				reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (chunks.length === 0) return resolve(undefined);
			const text = Buffer.concat(chunks).toString("utf-8");
			try {
				resolve(JSON.parse(text));
			} catch {
				resolve(undefined);
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
	res.end(text);
}

export interface HttpServerHandle {
	port: number;
	close(): Promise<void>;
}

export async function startHttpServer(
	config: Config,
	jobs: JobManager,
	audit: AuditLog,
): Promise<HttpServerHandle> {
	const sessions = new Map<string, SessionEntry>();
	const buckets = new Map<string, { count: number; resetAt: number }>();
	const oauth = new OAuthServer({ config, audit });

	const rateLimited = (remote: string): boolean => {
		if (config.rateLimitPerSecond <= 0) return false;
		const now = Date.now();
		const bucket = buckets.get(remote);
		if (!bucket || bucket.resetAt <= now) {
			buckets.set(remote, { count: 1, resetAt: now + 1000 });
			return false;
		}
		bucket.count++;
		return bucket.count > config.rateLimitPerSecond;
	};

	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const remote = remoteOf(req);

		if (url.pathname === "/healthz") {
			sendJson(res, 200, { ok: true, version: "0.1.0" });
			return;
		}
		if (await oauth.handle(req, res, url)) {
			return;
		}
		if (url.pathname !== config.path) {
			sendJson(res, 404, { error: "not found" });
			return;
		}

		const auth = req.headers.authorization;
		const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : undefined;
		const staticallyAuthorized = tokenMatches(config.token ?? "", bearer);
		const oauthAuthorized = bearer ? oauth.verifyAccessToken(bearer).ok : false;
		if (!staticallyAuthorized && !oauthAuthorized) {
			res.writeHead(401, {
				"www-authenticate": `Bearer realm="pi-mcp-remote", resource_metadata="${oauth.resourceMetadataUrl(req)}"`,
			});
			res.end("unauthorized");
			return;
		}
		if (rateLimited(remote)) {
			sendJson(res, 429, { error: "rate limited" });
			return;
		}

		const sessionId = req.headers["mcp-session-id"];
		const knownSession = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;

		try {
			if (req.method === "POST") {
				const body = await readBody(req, config.maxBodyBytes);
				if (body === undefined) {
					sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
					return;
				}
				if (knownSession) {
					await knownSession.transport.handleRequest(req, res, body);
					return;
				}
				const isInitialize = (body as { method?: string })?.method === "initialize";
				if (!isInitialize) {
					sendJson(res, 400, {
						jsonrpc: "2.0",
						error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" },
						id: null,
					});
					return;
				}
				const session = { workspace: config.workspace, sessionId: null as string | null, remote };
				const transport = new StreamableHTTPServerTransport({
					sessionIdGenerator: () => randomUUID(),
					onsessioninitialized: (id) => {
						session.sessionId = id;
						sessions.set(id, { transport, createdAt: Date.now() });
					},
				});
				transport.onclose = () => {
					const id = typeof session.sessionId === "string" ? session.sessionId : undefined;
					if (id) sessions.delete(id);
				};
				const server = createMcpServer({ config, jobs, audit, session });
				await server.connect(transport);
				await transport.handleRequest(req, res, body);
				return;
			}

			if (req.method === "GET") {
				if (!knownSession) {
					sendJson(res, 400, { error: "Mcp-Session-Id header is required" });
					return;
				}
				await knownSession.transport.handleRequest(req, res);
				return;
			}

			if (req.method === "DELETE") {
				if (!knownSession) {
					sendJson(res, 404, { error: "session not found" });
					return;
				}
				await knownSession.transport.handleRequest(req, res);
				const id = typeof sessionId === "string" ? sessionId : undefined;
				if (id) sessions.delete(id);
				return;
			}

			sendJson(res, 405, { error: "method not allowed" });
		} catch (error) {
			const statusCode = (error as { statusCode?: number }).statusCode ?? 500;
			if (!res.headersSent) sendJson(res, statusCode, { error: error instanceof Error ? error.message : String(error) });
			else res.end();
		}
	};

	const server = http.createServer((req, res) => {
		void handle(req, res);
	});
	// Keep SSE connections open; tune Node's defaults for long-lived streams.
	server.keepAliveTimeout = 65_000;
	server.headersTimeout = 66_000;

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(config.port, config.host, () => resolve());
	});
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : config.port;

	return {
		port,
		async close() {
			for (const entry of sessions.values()) {
				await entry.transport.close().catch(() => {});
			}
			sessions.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
