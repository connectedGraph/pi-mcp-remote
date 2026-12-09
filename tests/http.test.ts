import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit.ts";
import type { Config } from "../src/config.ts";
import { startHttpServer } from "../src/http.ts";
import { JobManager } from "../src/jobs.ts";
import { createLocalBashOperations } from "../src/vendor/pi/bash.ts";

async function makeServer(token: string) {
	const stateDir = await mkdtemp(join(tmpdir(), "pi-mcp-http-"));
	const config: Config = {
		transport: "http",
		host: "127.0.0.1",
		port: 0,
		path: "/mcp",
		token,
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
		publicUrl: "https://test.example",
		oauthPassword: token,
		oauthClientId: undefined,
		oauthClientSecret: undefined,
	};
	const jobs = new JobManager({ operations: createLocalBashOperations(), jobDir: config.jobDir });
	await jobs.init();
	const handle = await startHttpServer(config, jobs, new AuditLog(config.auditPath, false));
	return { handle, jobs, config };
}

const initialize = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
};

test("http: rejects requests without a valid bearer token", async () => {
	const { handle, jobs } = await makeServer("secret-token");
	try {
		const base = `http://127.0.0.1:${handle.port}/mcp`;
		const none = await fetch(base, { method: "POST", body: JSON.stringify(initialize) });
		assert.equal(none.status, 401);
		const wrong = await fetch(base, {
			method: "POST",
			headers: { authorization: "Bearer nope" },
			body: JSON.stringify(initialize),
		});
		assert.equal(wrong.status, 401);
	} finally {
		await handle.close();
		await jobs.shutdown();
	}
});

test("http: initializes a session and serves tools/list", async () => {
	const { handle, jobs } = await makeServer("secret-token");
	try {
		const base = `http://127.0.0.1:${handle.port}/mcp`;
		const headers = {
			authorization: "Bearer secret-token",
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		};
		const init = await fetch(base, { method: "POST", headers, body: JSON.stringify(initialize) });
		assert.equal(init.status, 200);
		const sessionId = init.headers.get("mcp-session-id");
		assert.ok(sessionId);
		await init.text();

		const listed = await fetch(base, {
			method: "POST",
			headers: { ...headers, "mcp-session-id": sessionId },
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
		});
		assert.equal(listed.status, 200);
		const body = await listed.text();
		assert.match(body, /"job_output"/);
		assert.match(body, /"bash"/);

		const del = await fetch(base, { method: "DELETE", headers: { ...headers, "mcp-session-id": sessionId } });
		assert.ok(del.status === 200 || del.status === 204);
	} finally {
		await handle.close();
		await jobs.shutdown();
	}
});

test("http: healthz is open and unknown paths are not", async () => {
	const { handle, jobs } = await makeServer("secret-token");
	try {
		const health = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
		assert.equal(health.status, 200);
		const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
		assert.equal(missing.status, 404);
	} finally {
		await handle.close();
		await jobs.shutdown();
	}
});
