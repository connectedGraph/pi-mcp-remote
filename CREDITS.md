# Credits and upstream attribution

## pi (upstream)

- Package: `@earendil-works/pi-coding-agent` v1.7.0
- Repository: https://github.com/earendil-works/pi
- License: MIT
- Copyright: the pi authors

Everything under `src/vendor/pi/` originates from pi. The files were recovered from
the published npm package's source maps (`sourcesContent`), which contain the original
TypeScript, and are reproduced here with minimal changes. They are not a reimplementation:
the process-group handling, output accumulation, exact multi-block editing, and
per-file mutation queue are pi's own code, kept 1:1 where possible.

### Vendored files and changes

| File | Change |
| --- | --- |
| `bash.ts` | Removed TUI/model dependencies. Added `cwd`, `background`, and a default 120 s sync timeout. |
| `read.ts` | Replaced the photon image pipeline with a local base64 encoder and an 8 MB inline limit. |
| `write.ts` | Removed the renderer and wrapper; kept pi's file creation logic. |
| `edit.ts` | Removed the renderer; kept exact/fuzzy matching, BOM and CRLF preservation, and diff output. |
| `edit-diff.ts` | Unchanged. |
| `file-mutation-queue.ts` | Unchanged; serializes concurrent writes to the same file. |
| `output-accumulator.ts` | Unchanged; tail truncation (2000 lines / 50 KB) with full output spilled to a temp file. |
| `output-files.ts` | Unchanged. |
| `child-process.ts` | Unchanged; waits for stdio pipes to drain without hanging on grandchildren. |
| `shell.ts` | Trimmed `getBinDir` and cross-spawn/xattr dependencies. |
| `paths.ts`, `path-utils.ts`, `mime.ts`, `text.ts`, `truncate.ts` | Unchanged or trimmed imports. |
| `types.ts` | Local `ToolDefinition` / `ToolResult` / `ToolContext`, replacing `pi-agent-core` types. |

If you redistribute this project, keep this file and the upstream MIT notice in `LICENSE`.

## This project

The bridge that turns pi's executor into a remote MCP server is new code:

- `src/server.ts` — MCP tool registration (`bash`, `read`, `write`, `edit`, job tools)
- `src/http.ts` — Streamable HTTP transport, bearer auth, rate limiting, sessions
- `src/oauth.ts` — MCP authorization server (discovery, DCR, PKCE, tokens)
- `src/jobs.ts` — background job manager and incremental log reads
- `src/audit.ts` — JSONL audit log
- `src/config.ts`, `src/index.ts` — environment and entrypoints
