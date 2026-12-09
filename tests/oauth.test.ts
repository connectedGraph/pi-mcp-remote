import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit.ts";
import type { Config } from "../src/config.ts";
import { startHttpServer } from "../src/http.ts";
import { JobManager } from "../src/jobs.ts";
import { createLocalBashOperations } from "../src/vendor/pi/bash.ts";

async function makeServer() {
	const stateDir = await mkdtemp(join(tmpdir(), "pi-mcp-oauth-"));
	const config: Config = {
		transport: "http",
		host: "127.0.0.1",
		port: 0,
		path: "/mcp",
		token: "static-token",
		workspace: stateDir,
		shellPath: undefined,
		readonly: false,
		syncTimeoutSeconds: 30,
		stateDir,
		jobDir: join(stateDir, "jobs"),
		audit: false,
		auditPath: join(stateDir, "audit.jsonl"),
		maxBodyBytes: 1024 * 1024,
		rateLimitPerSecond: 1000,
		jobTtlMinutes: 60,
		publicUrl: "https://remote.example",
		oauthPassword: "oauth-pass",
		oauthClientId: undefined,
		oauthClientSecret: undefined,
	};
	const jobs = new JobManager({ operations: createLocalBashOperations(), jobDir: config.jobDir });
	await jobs.init();
	const handle = await startHttpServer(config, jobs, new AuditLog(config.auditPath, false));
	return { handle, jobs, base: `http://127.0.0.1:${handle.port}` };
}

const pkce = () => {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	return { verifier, challenge };
};

test("oauth: protected resource and AS metadata are discoverable", async () => {
	const { handle, jobs, base } = await makeServer();
	try {
		const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
		assert.equal(pr.resource, "https://remote.example/mcp");
		assert.deepEqual(pr.authorization_servers, ["https://remote.example"]);

		const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
		assert.equal(as.issuer, "https://remote.example");
		assert.equal(as.registration_endpoint, "https://remote.example/register");
		assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
	} finally {
		await handle.close();
		await jobs.shutdown();
	}
});

test("oauth: 401 advertises resource metadata", async () => {
	const { handle, jobs, base } = await makeServer();
	try {
		const res = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
		assert.equal(res.status, 401);
		assert.match(
			res.headers.get("www-authenticate") ?? "",
			/resource_metadata="https:\/\/remote\.example\/\.well-known\/oauth-protected-resource\/mcp"/,
		);
	} finally {
		await handle.close();
		await jobs.shutdown();
	}
});

test("oauth: DCR -> authorize -> token -> /mcp works end to end", async () => {
	const { handle, jobs, base } = await makeServer();
	try {
		const redirectUri = "https://gemini.google.com/oauth/callback";
		const reg = await fetch(`${base}/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				redirect_uris: [redirectUri],
				client_name: "gemini",
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
			}),
		});
		assert.equal(reg.status, 201);
		const client = await reg.json();
		assert.ok(client.client_id);

		const { verifier, challenge } = pkce();
		const params = new URLSearchParams({
			response_type: "code",
			client_id: client.client_id,
			redirect_uri: redirectUri,
			code_challenge: challenge,
			code_challenge_method: "S256",
			state: "xyz",
			scope: "mcp",
		});
		const page = await fetch(`${base}/authorize?${params}`);
		assert.equal(page.status, 200);
		assert.match(await page.text(), /授权密码/);

		const approval = await fetch(`${base}/authorize?${params}`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ ...Object.fromEntries(params), password: "oauth-pass" }).toString(),
			redirect: "manual",
		});
		assert.equal(approval.status, 302);
		const location = new URL(approval.headers.get("location")!);
		assert.equal(location.origin + location.pathname, redirectUri);
		assert.equal(location.searchParams.get("state"), "xyz");
		const code = location.searchParams.get("code")!;
		assert.ok(code);

		const tokenRes = await fetch(`${base}/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: redirectUri,
				client_id: client.client_id,
				code_verifier: verifier,
			}).toString(),
		});
		assert.equal(tokenRes.status, 200);
		const tokens = await tokenRes.json();
		assert.ok(tokens.access_token);
		assert.ok(tokens.refresh_token);

		const init = await fetch(`${base}/mcp`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${tokens.access_token}`,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
			}),
		});
		assert.equal(init.status, 200);
		await init.text();

		const wrongVerifier = await fetch(`${base}/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: redirectUri,
				client_id: client.client_id,
				code_verifier: "wrong",
			}).toString(),
		});
		assert.equal(wrongVerifier.status, 400);
	} finally {
		await handle.close();
		await jobs.shutdown();
	}
});

test("oauth: wrong authorize password is rejected", async () => {
	const { handle, jobs, base } = await makeServer();
	try {
		const redirectUri = "https://gemini.google.com/oauth/callback";
		const reg = await fetch(`${base}/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "gemini", token_endpoint_auth_method: "none" }),
		});
		const client = await reg.json();
		const { challenge } = pkce();
		const params = new URLSearchParams({
			response_type: "code",
			client_id: client.client_id,
			redirect_uri: redirectUri,
			code_challenge: challenge,
			code_challenge_method: "S256",
		});
		const res = await fetch(`${base}/authorize?${params}`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ ...Object.fromEntries(params), password: "nope" }).toString(),
			redirect: "manual",
		});
		assert.equal(res.status, 200);
		assert.match(await res.text(), /密码不正确/);
	} finally {
		await handle.close();
		await jobs.shutdown();
	}
});
