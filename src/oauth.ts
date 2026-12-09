/**
 * Minimal OAuth 2.1 authorization server for MCP clients that cannot send a
 * static bearer header (Gemini's "Connected Apps", Claude's custom connectors).
 *
 * Implements the discovery + DCR + authorization-code(+PKCE) flow from the MCP
 * authorization spec:
 *   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
 *   GET  /.well-known/oauth-authorization-server[/mcp] RFC 8414
 *   POST /register                                     RFC 7591
 *   GET  /authorize                                    授权页
 *   POST /authorize                                    密码确认
 *   POST /token                                        code / refresh_token
 *
 * Tokens are stateless HMAC-signed strings, so a restart does not invalidate
 * existing grants. The signing secret derives from the configured client secret
 * (or the static MCP token when none is set).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { Config } from "./config.ts";
import type { AuditLog } from "./audit.ts";

const ACCESS_TTL_SECONDS = 60 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const CODE_TTL_SECONDS = 5 * 60;
const PASSWORD_WINDOW_MS = 60_000;
const PASSWORD_ATTEMPTS = 10;

function b64url(input: Buffer | string): string {
	return Buffer.from(input).toString("base64url");
}

function fromB64url(input: string): Buffer {
	return Buffer.from(input, "base64url");
}

function sha256(value: string | Buffer): Buffer {
	return createHash("sha256").update(value).digest();
}

function safeEqualString(left: string, right: string): boolean {
	return timingSafeEqual(sha256(left), sha256(right));
}

interface TokenPayload {
	typ: "code" | "access" | "refresh" | "client";
	cid: string;
	exp: number;
	ru?: string;
	cc?: string;
	ccm?: string;
	scope?: string;
	name?: string;
	/** DCR client token_endpoint_auth_method. */
	am?: "none" | "client_secret_post" | "client_secret_basic";
}

interface RegisteredClient {
	clientId: string;
	clientSecret: string | null;
	redirectUris: string[] | null; // null = any https / localhost (manual client)
	name: string;
	authMethod: "none" | "client_secret_post" | "client_secret_basic";
}

export interface OAuthServerOptions {
	config: Config;
	audit: AuditLog;
}

export class OAuthServer {
	private readonly config: Config;
	private readonly audit: AuditLog;
	private readonly secret: Buffer;
	private readonly password: string;
	private readonly fixedClient: RegisteredClient;
	private readonly passwordAttempts = new Map<string, { count: number; resetAt: number }>();

	constructor(options: OAuthServerOptions) {
		this.config = options.config;
		this.audit = options.audit;
		const signingKey = options.config.oauthClientSecret || options.config.token || "pi-mcp-remote";
		this.secret = sha256(`pi-mcp-oauth:${signingKey}`);
		// The authorization page password falls back to the static token so an
		// existing deployment can connect without adding configuration.
		this.password = options.config.oauthPassword || options.config.token || "";
		this.fixedClient = {
			clientId: options.config.oauthClientId || "pi-mcp-remote",
			clientSecret: options.config.oauthClientSecret || null,
			redirectUris: null,
			name: "pi-mcp-remote (manual client)",
			authMethod: options.config.oauthClientSecret ? "client_secret_post" : "none",
		};
	}

	/** Absolute base URL of this server, as seen by the client. */
	baseUrl(req: IncomingMessage): string {
		if (this.config.publicUrl) return this.config.publicUrl.replace(/\/+$/, "");
		const proto =
			(typeof req.headers["x-forwarded-proto"] === "string" && req.headers["x-forwarded-proto"].split(",")[0]) ||
			"http";
		const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${this.config.port}`;
		return `${proto}://${host}`;
	}

	/** RFC 9728 metadata URL for the 401 challenge. */
	resourceMetadataUrl(req: IncomingMessage): string {
		const path = this.config.path;
		return `${this.baseUrl(req)}/.well-known/oauth-protected-resource${path}`;
	}

	/** True when the Authorization header carries a valid OAuth access token. */
	verifyAccessToken(token: string): { ok: boolean; clientId?: string } {
		const payload = this.verify<TokenPayload>(token, "access");
		if (!payload) return { ok: false };
		return { ok: true, clientId: payload.cid };
	}

	/**
	 * Handle OAuth endpoints. Returns true when the request was handled here;
	 * false lets the caller fall through to the MCP transport.
	 */
	async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
		const path = url.pathname;
		const routes: Array<[string, (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void]> = [
			["/.well-known/oauth-protected-resource", (rq, rs) => this.protectedResourceMetadata(rq, rs, this.baseUrl(rq))],
			[
				`/.well-known/oauth-protected-resource${this.config.path}`,
				(rq, rs) => this.protectedResourceMetadata(rq, rs, `${this.baseUrl(rq)}${this.config.path}`),
			],
			["/.well-known/oauth-authorization-server", (rq, rs) => this.authorizationServerMetadata(rq, rs)],
			[
				`/.well-known/oauth-authorization-server${this.config.path}`,
				(rq, rs) => this.authorizationServerMetadata(rq, rs),
			],
			["/.well-known/openid-configuration", (rq, rs) => this.authorizationServerMetadata(rq, rs)],
			["/register", (rq, rs) => this.register(rq, rs)],
			["/authorize", (rq, rs, u) => this.authorize(rq, rs, u)],
			["/token", (rq, rs) => this.token(rq, rs)],
		];
		for (const [route, handler] of routes) {
			if (path === route) {
				await handler(req, res, url);
				return true;
			}
		}
		return false;
	}

	// ---------------------------------------------------------------- metadata

	private protectedResourceMetadata(req: IncomingMessage, res: ServerResponse, resource: string): void {
		this.json(res, 200, {
			resource,
			resource_name: "pi-mcp-remote",
			authorization_servers: [this.baseUrl(req)],
			bearer_methods_supported: ["header"],
			scopes_supported: ["mcp"],
		});
	}

	private authorizationServerMetadata(req: IncomingMessage, res: ServerResponse): void {
		const base = this.baseUrl(req);
		this.json(res, 200, {
			issuer: base,
			authorization_endpoint: `${base}/authorize`,
			token_endpoint: `${base}/token`,
			registration_endpoint: `${base}/register`,
			scopes_supported: ["mcp"],
			response_types_supported: ["code"],
			response_modes_supported: ["query"],
			grant_types_supported: ["authorization_code", "refresh_token"],
			token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
			code_challenge_methods_supported: ["S256"],
			service_documentation: "https://github.com/earendil-works/pi",
		});
	}

	// -------------------------------------------------------------------- DCR

	private async register(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== "POST") {
			this.json(res, 405, { error: "invalid_request", error_description: "POST required" });
			return;
		}
		const body = (await this.readJson(req)) as {
			redirect_uris?: unknown;
			client_name?: unknown;
			token_endpoint_auth_method?: unknown;
			grant_types?: unknown;
			scope?: unknown;
		} | null;
		const uris = Array.isArray(body?.redirect_uris) ? body!.redirect_uris.filter((u): u is string => typeof u === "string") : [];
		if (uris.length === 0) {
			this.json(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris is required" });
			return;
		}
		for (const uri of uris) {
			if (!this.isAllowedRedirectUri(uri, null)) {
				this.json(res, 400, { error: "invalid_redirect_uri", error_description: `not allowed: ${uri}` });
				return;
			}
		}
		const name = typeof body?.client_name === "string" ? body.client_name.slice(0, 200) : "dynamic client";
		const authMethod =
			body?.token_endpoint_auth_method === "client_secret_post" || body?.token_endpoint_auth_method === "client_secret_basic"
				? body.token_endpoint_auth_method
				: "none";
		const clientId = this.sign<TokenPayload>({
			typ: "client",
			cid: "",
			exp: 0,
			ru: JSON.stringify(uris),
			name,
			am: authMethod,
		});
		const clientSecret = authMethod === "none" ? null : this.deriveClientSecret(clientId);
		this.json(res, 201, {
			client_id: clientId,
			...(clientSecret ? { client_secret: clientSecret } : {}),
			client_id_issued_at: Math.floor(Date.now() / 1000),
			...(clientSecret ? { client_secret_expires_at: 0 } : {}),
			redirect_uris: uris,
			client_name: name,
			token_endpoint_auth_method: authMethod,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			scope: "mcp",
		});
	}

	// --------------------------------------------------------------- authorize

	private async authorize(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
		if (req.method === "GET") {
			this.renderAuthorize(res, url, undefined, req.socket.remoteAddress ?? "unknown");
			return;
		}
		if (req.method !== "POST") {
			this.json(res, 405, { error: "invalid_request", error_description: "GET or POST required" });
			return;
		}
		const form = new URLSearchParams(await this.readText(req));
		const params = new URLSearchParams(url.searchParams);
		for (const [key, value] of form) {
			if (key !== "password") params.set(key, value);
		}
		const remote = req.socket.remoteAddress ?? "unknown";
		const client = this.resolveClient(params.get("client_id") ?? "");
		const redirectUri = params.get("redirect_uri") ?? "";
		if (!client || !this.isAllowedRedirectUri(redirectUri, client.redirectUris)) {
			this.html(res, 400, this.page("授权失败", `<p>客户端或回调地址无效。</p>`));
			return;
		}
		if (this.isPasswordLocked(remote)) {
			this.html(res, 429, this.page("请求过多", `<p>密码尝试次数过多，请稍后再试。</p>`));
			return;
		}
		const password = form.get("password") ?? "";
		if (!this.password || !safeEqualString(password, this.password)) {
			this.notePasswordAttempt(remote, true);
			this.audit.record({
				remote,
				session: null,
				tool: "oauth_authorize",
				args: { client_id: params.get("client_id"), ok: false },
				ok: false,
				ms: 0,
				error: "bad password",
			});
			this.renderAuthorize(res, url, "密码不正确。");
			return;
		}
		this.notePasswordAttempt(remote, false);
		const state = params.get("state");
		const code = this.sign<TokenPayload>({
			typ: "code",
			cid: params.get("client_id")!,
			exp: Math.floor(Date.now() / 1000) + CODE_TTL_SECONDS,
			ru: redirectUri,
			cc: params.get("code_challenge") ?? undefined,
			ccm: params.get("code_challenge_method") ?? undefined,
			scope: params.get("scope") ?? "mcp",
		});
		const target = new URL(redirectUri);
		target.searchParams.set("code", code);
		if (state !== null) target.searchParams.set("state", state);
		this.audit.record({
			remote,
			session: null,
			tool: "oauth_authorize",
			args: { client_id: params.get("client_id"), ok: true },
			ok: true,
			ms: 0,
		});
		res.writeHead(302, { location: target.toString() });
		res.end();
	}

	private renderAuthorize(res: ServerResponse, url: URL, error: string | undefined, remote?: string): void {
		const clientId = url.searchParams.get("client_id") ?? "";
		const redirectUri = url.searchParams.get("redirect_uri") ?? "";
		const client = this.resolveClient(clientId);
		if (!client || !this.isAllowedRedirectUri(redirectUri, client.redirectUris)) {
			if (remote) {
				this.audit.record({
					remote,
					session: null,
					tool: "oauth_authorize",
					args: { step: "validate", client_id: clientId.slice(0, 120), redirect_uri: redirectUri, known_client: !!client },
					ok: false,
					ms: 0,
					error: "invalid client or redirect_uri",
				});
			}
			this.html(res, 400, this.page("无效请求", `<p>client_id 或 redirect_uri 无效。</p>`));
			return;
		}
		let redirectHost = redirectUri;
		try {
			redirectHost = new URL(redirectUri).host;
		} catch {
			// keep raw
		}
		const fields = [...url.searchParams.entries()]
			.filter(([key]) => key !== "password")
			.map(
				([key, value]) =>
					`<input type="hidden" name="${this.escape(key)}" value="${this.escape(value)}">`,
			)
			.join("");
		const body = `
			<p class="lead">应用 <strong>${this.escape(client.name)}</strong> 请求访问本机的 pi-mcp-remote。</p>
			<p class="meta">授权后会跳回 <code>${this.escape(redirectHost)}</code>。请确认这是你信任的客户端。</p>
			${error ? `<p class="error">${this.escape(error)}</p>` : ""}
			<form method="POST">
				${fields}
				<label for="password">授权密码</label>
				<input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
				<button type="submit">授权</button>
			</form>
			<p class="hint">密码是服务端配置的 PI_MCP_OAUTH_PASSWORD（未配置时即 PI_MCP_TOKEN）。</p>`;
		this.html(res, 200, this.page("授权 pi-mcp-remote", body));
	}

	// ------------------------------------------------------------------- token

	private async token(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== "POST") {
			this.json(res, 405, { error: "invalid_request", error_description: "POST required" });
			return;
		}
		const form = new URLSearchParams(await this.readText(req));
		const basic = this.parseBasicAuth(req);
		const clientId = basic?.clientId ?? form.get("client_id") ?? "";
		const clientSecret = basic?.clientSecret ?? form.get("client_secret") ?? undefined;
		const client = this.resolveClient(clientId);
		if (!client) {
			this.tokenError(res, "invalid_client", "unknown client");
			return;
		}
		if (!this.checkClientSecret(client, clientSecret)) {
			this.tokenError(res, "invalid_client", "bad client secret");
			return;
		}

		const grantType = form.get("grant_type");
		if (grantType === "authorization_code") {
			const code = form.get("code") ?? "";
			const payload = this.verify<TokenPayload>(code, "code");
			if (!payload || payload.cid !== clientId) {
				this.tokenError(res, "invalid_grant", "code is invalid or expired");
				return;
			}
			if (payload.ru !== (form.get("redirect_uri") ?? "")) {
				this.tokenError(res, "invalid_grant", "redirect_uri mismatch");
				return;
			}
			if (payload.cc) {
				const verifier = form.get("code_verifier") ?? "";
				const computed = b64url(sha256(verifier));
				if (payload.ccm !== "S256" || !safeEqualString(computed, payload.cc)) {
					this.tokenError(res, "invalid_grant", "PKCE verification failed");
					return;
				}
			}
			this.issueTokens(res, clientId, payload.scope ?? "mcp");
			return;
		}
		if (grantType === "refresh_token") {
			const payload = this.verify<TokenPayload>(form.get("refresh_token") ?? "", "refresh");
			if (!payload || payload.cid !== clientId) {
				this.tokenError(res, "invalid_grant", "refresh token is invalid or expired");
				return;
			}
			this.issueTokens(res, clientId, payload.scope ?? "mcp");
			return;
		}
		this.tokenError(res, "unsupported_grant_type", "only authorization_code and refresh_token are supported");
	}

	private issueTokens(res: ServerResponse, clientId: string, scope: string): void {
		const now = Math.floor(Date.now() / 1000);
		this.json(res, 200, {
			access_token: this.sign<TokenPayload>({ typ: "access", cid: clientId, exp: now + ACCESS_TTL_SECONDS, scope }),
			token_type: "Bearer",
			expires_in: ACCESS_TTL_SECONDS,
			refresh_token: this.sign<TokenPayload>({ typ: "refresh", cid: clientId, exp: now + REFRESH_TTL_SECONDS, scope }),
			scope,
		});
	}

	// ----------------------------------------------------------------- helpers

	private sign<T extends TokenPayload>(payload: T): string {
		const body = b64url(JSON.stringify(payload));
		const mac = b64url(createHmac("sha256", this.secret).update(body).digest());
		return `${body}.${mac}`;
	}

	private verify<T extends TokenPayload>(token: string, typ: T["typ"]): T | null {
		const dot = token.indexOf(".");
		if (dot <= 0) return null;
		const body = token.slice(0, dot);
		const mac = token.slice(dot + 1);
		const expected = b64url(createHmac("sha256", this.secret).update(body).digest());
		if (!safeEqualString(mac, expected)) return null;
		let payload: T;
		try {
			payload = JSON.parse(fromB64url(body).toString("utf-8")) as T;
		} catch {
			return null;
		}
		if (payload.typ !== typ) return null;
		if (payload.exp > 0 && payload.exp < Math.floor(Date.now() / 1000)) return null;
		return payload;
	}

	private deriveClientSecret(clientId: string): string {
		return b64url(createHmac("sha256", this.secret).update(`client-secret:${clientId}`).digest()).slice(0, 43);
	}

	private checkClientSecret(client: RegisteredClient, provided: string | undefined): boolean {
		if (client.authMethod === "none") return true;
		if (!client.clientSecret) return true;
		if (!provided) return false;
		return safeEqualString(provided, client.clientSecret);
	}

	private resolveClient(clientId: string): RegisteredClient | null {
		if (clientId === this.fixedClient.clientId) return this.fixedClient;
		// Gemini's connector UI has two boxes (Client ID / Client secret) but some
		// builds send the secret in the client_id field and omit the secret. Treat
		// the configured secret as an alias so either spelling works. The alias is
		// already a full credential, so no separate secret is required.
		if (this.config.oauthClientSecret && clientId && safeEqualString(clientId, this.config.oauthClientSecret)) {
			return { ...this.fixedClient, clientId, clientSecret: null, authMethod: "none" };
		}
		const payload = this.verify<TokenPayload>(clientId, "client");
		if (!payload || !payload.ru) return null;
		let uris: string[];
		try {
			uris = JSON.parse(payload.ru);
		} catch {
			return null;
		}
		return {
			clientId,
			clientSecret: this.deriveClientSecret(clientId),
			redirectUris: uris,
			name: payload.name ?? "dynamic client",
			authMethod: payload.am ?? "none",
		};
	}

	private isAllowedRedirectUri(uri: string, registered: string[] | null): boolean {
		let parsed: URL;
		try {
			parsed = new URL(uri);
		} catch {
			return false;
		}
		if (registered) return registered.includes(uri);
		// Manual / fixed client: accept https and loopback only. Gemini uses
		// https://gemini.google.com/...; local test clients use localhost.
		if (parsed.protocol === "https:") return true;
		if (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) return true;
		return false;
	}

	private parseBasicAuth(req: IncomingMessage): { clientId: string; clientSecret: string } | null {
		const header = req.headers.authorization;
		if (!header || !header.startsWith("Basic ")) return null;
		try {
			const decoded = Buffer.from(header.slice(6), "base64").toString("utf-8");
			const colon = decoded.indexOf(":");
			if (colon === -1) return null;
			return { clientId: decoded.slice(0, colon), clientSecret: decoded.slice(colon + 1) };
		} catch {
			return null;
		}
	}

	private isPasswordLocked(remote: string): boolean {
		const state = this.passwordAttempts.get(remote);
		if (!state) return false;
		if (state.resetAt <= Date.now()) {
			this.passwordAttempts.delete(remote);
			return false;
		}
		return state.count >= PASSWORD_ATTEMPTS;
	}

	private notePasswordAttempt(remote: string, failed: boolean): void {
		if (!failed) {
			this.passwordAttempts.delete(remote);
			return;
		}
		const now = Date.now();
		const state = this.passwordAttempts.get(remote);
		if (!state || state.resetAt <= now) this.passwordAttempts.set(remote, { count: 1, resetAt: now + PASSWORD_WINDOW_MS });
		else state.count++;
	}

	private async readText(req: IncomingMessage): Promise<string> {
		const chunks: Buffer[] = [];
		let total = 0;
		for await (const chunk of req) {
			total += (chunk as Buffer).length;
			if (total > this.config.maxBodyBytes) throw new Error("body too large");
			chunks.push(chunk as Buffer);
		}
		return Buffer.concat(chunks).toString("utf-8");
	}

	private async readJson(req: IncomingMessage): Promise<unknown | null> {
		const text = await this.readText(req);
		if (!text) return null;
		try {
			return JSON.parse(text);
		} catch {
			return null;
		}
	}

	private json(res: ServerResponse, status: number, body: unknown): void {
		const text = JSON.stringify(body);
		res.writeHead(status, {
			"content-type": "application/json",
			"cache-control": "no-store",
			"content-length": Buffer.byteLength(text),
		});
		res.end(text);
	}

	private tokenError(res: ServerResponse, error: string, description: string): void {
		this.json(res, 400, { error, error_description: description });
	}

	private html(res: ServerResponse, status: number, body: string): void {
		res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
		res.end(body);
	}

	private escape(value: string): string {
		return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	}

	private page(title: string, body: string): string {
		return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${this.escape(title)}</title>
<style>
:root{color-scheme:dark light}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#111318;color:#e8e9ed;
font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Noto Sans CJK SC",sans-serif}
main{width:min(420px,calc(100vw - 32px));padding:32px;border:1px solid #262a33;border-radius:16px;background:#171a21}
h1{margin:0 0 20px;font-size:20px}
.lead{margin:0 0 8px}
.meta{margin:0 0 24px;color:#9aa1ad;font-size:14px}
code{background:#0e1015;padding:2px 6px;border-radius:6px;font-size:13px}
.error{margin:0 0 16px;padding:10px 12px;border-radius:8px;background:#3a1414;color:#ffb4b4;font-size:14px}
label{display:block;margin:0 0 8px;font-size:14px;color:#9aa1ad}
input[type=password]{width:100%;box-sizing:border-box;padding:12px 14px;border-radius:10px;border:1px solid #2e333e;
background:#0e1015;color:inherit;font-size:16px}
button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:10px;background:#4c7dff;color:#fff;font-size:16px;cursor:pointer}
button:hover{background:#3f6ce6}
.hint{margin:20px 0 0;color:#6f7682;font-size:13px}
</style></head><body><main><h1>${this.escape(title)}</h1>${body}</main></body></html>`;
	}
}
