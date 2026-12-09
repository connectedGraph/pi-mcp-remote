import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashToolDefinition, createLocalBashOperations } from "../src/vendor/pi/bash.ts";
import { createEditToolDefinition } from "../src/vendor/pi/edit.ts";
import { createReadToolDefinition } from "../src/vendor/pi/read.ts";
import { createWriteToolDefinition } from "../src/vendor/pi/write.ts";
import { JobManager } from "../src/jobs.ts";

async function scratch(): Promise<string> {
	return mkdtemp(join(tmpdir(), "pi-mcp-test-"));
}

test("bash runs and returns combined output", async () => {
	const cwd = await scratch();
	const bash = createBashToolDefinition(cwd);
	const result = await bash.execute("t", { command: "echo out; echo err >&2" });
	assert.equal(result.isError, undefined);
	assert.match((result.content[0] as { text: string }).text, /out[\s\S]*err/);
});

test("bash reports non-zero exit as an error result", async () => {
	const cwd = await scratch();
	const bash = createBashToolDefinition(cwd);
	const result = await bash.execute("t", { command: "echo boom; exit 7" });
	assert.equal(result.isError, true);
	assert.match((result.content[0] as { text: string }).text, /Command exited with code 7/);
});

test("bash timeout kills the process group, not just the shell", async () => {
	const cwd = await scratch();
	const bash = createBashToolDefinition(cwd);
	const started = Date.now();
	await assert.rejects(
		bash.execute("t", { command: "sleep 30 & wait", timeout: 1 }),
		/timed out after 1 seconds/,
	);
	const elapsed = Date.now() - started;
	assert.ok(elapsed < 5000, `timeout should return promptly, took ${elapsed}ms`);
});

test("bash truncates large output and points at the full file", async () => {
	const cwd = await scratch();
	const bash = createBashToolDefinition(cwd);
	const result = await bash.execute("t", { command: "seq 1 5000" });
	const text = (result.content[0] as { text: string }).text;
	assert.match(text, /\[Showing lines \d+-\d+ of 5000\. Full output: \//);
	const path = text.match(/Full output: (\S+?)\]/)?.[1];
	assert.ok(path);
	const full = await readFile(path, "utf-8");
	assert.match(full, /^1\n2\n/m);
});

test("bash cwd is resolved relative to the session cwd", async () => {
	const cwd = await scratch();
	await writeFile(join(cwd, "marker.txt"), "ok");
	const bash = createBashToolDefinition(cwd);
	const result = await bash.execute("t", { command: "cat marker.txt", cwd: "." });
	assert.match((result.content[0] as { text: string }).text, /ok/);
});

test("read returns text with line continuation hints", async () => {
	const cwd = await scratch();
	await writeFile(join(cwd, "lines.txt"), Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n"));
	const read = createReadToolDefinition(cwd);
	const result = await read.execute("t", { path: "lines.txt", limit: 3 });
	const text = (result.content[0] as { text: string }).text;
	assert.match(text, /line1\nline2\nline3/);
	assert.match(text, /7 more lines in file\. Use offset=4 to continue\./);
});

test("read returns images as image content", async () => {
	const cwd = await scratch();
	// 1x1 transparent PNG
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
		"base64",
	);
	await writeFile(join(cwd, "dot.png"), png);
	const read = createReadToolDefinition(cwd);
	const result = await read.execute("t", { path: "dot.png" });
	assert.equal(result.content[1]?.type, "image");
	assert.equal((result.content[1] as { mimeType: string }).mimeType, "image/png");
});

test("edit applies multiple non-overlapping replacements", async () => {
	const cwd = await scratch();
	await writeFile(join(cwd, "a.txt"), "alpha\nbeta\ngamma\n");
	const edit = createEditToolDefinition(cwd);
	const result = await edit.execute("t", {
		path: "a.txt",
		edits: [
			{ oldText: "alpha", newText: "ALPHA" },
			{ oldText: "gamma", newText: "GAMMA" },
		],
	});
	assert.match((result.content[0] as { text: string }).text, /replaced 2 block/);
	assert.equal(await readFile(join(cwd, "a.txt"), "utf-8"), "ALPHA\nbeta\nGAMMA\n");
});

test("edit preserves CRLF and BOM", async () => {
	const cwd = await scratch();
	const original = "﻿one\r\ntwo\r\nthree\r\n";
	await writeFile(join(cwd, "crlf.txt"), original);
	const edit = createEditToolDefinition(cwd);
	await edit.execute("t", { path: "crlf.txt", edits: [{ oldText: "two", newText: "TWO" }] });
	assert.equal(await readFile(join(cwd, "crlf.txt"), "utf-8"), "﻿one\r\nTWO\r\nthree\r\n");
});

test("write creates parent directories", async () => {
	const cwd = await scratch();
	const write = createWriteToolDefinition(cwd);
	await write.execute("t", { path: "deep/nested/file.txt", content: "hi" });
	assert.equal(await readFile(join(cwd, "deep/nested/file.txt"), "utf-8"), "hi");
});

test("background job runs, reports output, and exits", async () => {
	const cwd = await scratch();
	const jobs = new JobManager({
		operations: createLocalBashOperations(),
		jobDir: join(cwd, "jobs"),
	});
	await jobs.init();
	const job = jobs.start("echo first; sleep 0.3; echo done", cwd);
	const read1 = await jobs.read(job.id);
	assert.match(read1.output, /first/);
	const read2 = await jobs.read(job.id, { waitSeconds: 3 });
	assert.equal(read2.snapshot.status, "exited");
	assert.equal(read2.snapshot.exitCode, 0);
	assert.match(read2.snapshot.tail, /done/);
	await jobs.shutdown();
});

test("job_kill stops a long-running job", async () => {
	const cwd = await scratch();
	const jobs = new JobManager({
		operations: createLocalBashOperations(),
		jobDir: join(cwd, "jobs"),
	});
	await jobs.init();
	const job = jobs.start("sleep 60", cwd);
	await new Promise((resolve) => setTimeout(resolve, 200));
	const snapshot = await jobs.kill(job.id);
	assert.equal(snapshot.status, "killed");
	await jobs.shutdown();
});
