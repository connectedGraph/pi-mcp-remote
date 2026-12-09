# pi-mcp-remote

A remote MCP server that exposes pi's shell and file tools to cloud LLMs over a
tunnel. Point Gemini web, a Claude connector, or any MCP client at one HTTPS URL
and let the model read files, run commands, and manage background jobs on your
own machine — no agent runtime in the cloud.

Static project page with the Gemini walkthrough screenshots:
https://connectedgraph.github.io/pi-mcp-remote/

```
Cloud LLM / connector
  └─ https://mcp.example.com/mcp     nginx: TLS, SSE unbuffered
       └─ 127.0.0.1:18788            frps on a relay VPS (loopback only)
            └─ frp tunnel            TLS + token
                 └─ 127.0.0.1:8788   pi-mcp-remote on your machine
```

## Why

pi's executor is good, but it is built for a local coding agent: `bash` has no
default timeout, there is no background job model, and the tools depend on the
TUI renderer and agent runtime. Cloud connectors need the opposite of that.

This project vendors pi's execution core 1:1 (MIT, see [CREDITS.md](CREDITS.md)),
strips the UI dependencies, and adds what remote use needs:

| pi mechanism | Kept |
| --- | --- |
| Process groups | `detached` children; timeout/interrupt kills the whole tree |
| Pipe draining | `waitForChildProcess` does not hang on grandchildren holding stdio |
| Output accumulation | 2000 lines / 50 KB tail, full output spilled to a temp file |
| Streaming line reads | large files do not blow up memory; offset/limit continuation |
| Exact multi-block edit | unique-match validation, fuzzy fallback, BOM/CRLF preservation |
| Per-file mutation queue | concurrent writes to one file are serialized |

Added here:

- **120 s default sync timeout** (configurable, max 600 s); longer work must use a
  background job
- **Background jobs** with on-disk logs and incremental `job_output` reads
- **Session workspace** — relative paths resolve against `PI_MCP_WORKSPACE`
- **Bearer auth** with constant-time comparison, plus **OAuth 2.1** for connectors
- **Audit log** (JSONL) and **per-IP rate limiting**
- **Read-only mode** (`PI_MCP_READONLY=1`)

## Quickstart

Requires Node.js >= 22 on the machine that will be controlled.

```bash
git clone https://github.com/connectedGraph/pi-mcp-remote
cd pi-mcp-remote
PUBLIC_URL=https://mcp.example.com ./install.sh
```

`install.sh` builds the bundle, writes `~/.config/pi-mcp-remote/env` with a fresh
token and OAuth credentials, installs a systemd user service, and prints the
credentials. The service listens on `127.0.0.1:8788` only.

Then deploy the tunnel and reverse proxy: see [deploy/README.md](deploy/README.md).
The short version is one relay VPS running `frps` and nginx, one certificate,
and a DNS record.

## Connecting clients

### Bearer token (custom clients, scripts, Claude Code)

```json
{
  "mcpServers": {
    "remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer <PI_MCP_TOKEN>" }
    }
  }
}
```

### OAuth (Gemini web, Claude web connectors)

The server implements the MCP authorization flow:

| Endpoint | Purpose |
| --- | --- |
| `GET /.well-known/oauth-protected-resource[/mcp]` | RFC 9728 resource metadata |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata |
| `POST /register` | Dynamic Client Registration |
| `GET/POST /authorize` | Password-gated authorization page |
| `POST /token` | authorization_code + PKCE, refresh_token |

Tokens are stateless HMAC-signed strings (access 1 h, refresh 30 d), so a restart
does not invalidate grants. The static bearer token keeps working alongside OAuth.

For Gemini: Settings → Task settings → enable **Network access for remote
computer**, then Settings → Developer Mode → Create new and paste the URL. See
[docs/gemini.md](docs/gemini.md) and the screenshots in `docs/screenshots/` for
the exact UI path. The browser authorization page asks for
`PI_MCP_OAUTH_PASSWORD`.

## Tools

```json
{ "command": "npm test", "cwd": ".", "timeout": 90, "background": false }
```

- `cwd` is relative to the workspace or absolute
- sync mode: default 120 s, max 600 s
- non-zero exit → `isError: true`, output still returned
- output over 2000 lines or 50 KB is truncated to the tail; the full output goes
  to a temp file whose path is included in the text

Background mode returns a `job_id` and a log path. Follow it with `job_output`:

```json
{ "job_id": "a1b2c3d4e5" }
{ "job_id": "a1b2c3d4e5", "wait_seconds": 30 }
{ "job_id": "a1b2c3d4e5", "tail": true }
```

`read`, `write`, and `edit` behave like pi's tools: line-range reads with
continuation hints, parent-directory creation, unique multi-block edits with
BOM/CRLF preservation.

## Configuration

Environment variables live in `~/.config/pi-mcp-remote/env`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_MCP_TRANSPORT` | `http` | `stdio` or `http` |
| `PI_MCP_HOST` | `127.0.0.1` | Listen address. Never use `0.0.0.0` in public setups. |
| `PI_MCP_PORT` | `8788` | Listen port |
| `PI_MCP_PATH` | `/mcp` | MCP endpoint path |
| `PI_MCP_TOKEN` | — | Static bearer token (required in http mode) |
| `PI_MCP_WORKSPACE` | `$HOME` | Session workspace root |
| `PI_MCP_READONLY` | `0` | `1` disables bash/write/edit |
| `PI_MCP_SYNC_TIMEOUT` | `120` | Default bash sync timeout (seconds) |
| `PI_MCP_STATE_DIR` | `~/.local/state/pi-mcp-remote` | Job logs and audit |
| `PI_MCP_AUDIT` | `1` | Write the JSONL audit log |
| `PI_MCP_RATE_LIMIT` | `20` | Requests per second per IP; `0` disables |
| `PI_MCP_JOB_TTL_MINUTES` | `60` | How long finished jobs are kept |
| `PI_MCP_MAX_BODY_BYTES` | `16MB` | Request body limit |
| `PI_MCP_PUBLIC_URL` | derived from headers | Public base URL for OAuth metadata |
| `PI_MCP_OAUTH_PASSWORD` | falls back to `PI_MCP_TOKEN` | Authorization page password |
| `PI_MCP_OAUTH_CLIENT_ID` | `pi-mcp-remote` | Manual client ID |
| `PI_MCP_OAUTH_CLIENT_SECRET` | derived from token | Manual client secret; also the token signing key |

`GET /healthz` is unauthenticated and returns only liveness.

## Security model

**The `bash` tool hands over the whole machine.** The tunnel and the token are
the only locks:

- never bind `0.0.0.0`; let the tunnel reach `127.0.0.1`
- use at least 32 random bytes for the token, stored in a 600 file
- scope `PI_MCP_WORKSPACE` to the directory the model should actually use
- enable `PI_MCP_READONLY=1` when the model only needs to read
- review `~/.local/state/pi-mcp-remote/audit.jsonl`
- do not run as root; if the account has passwordless sudo, the model has root

See [docs/security.md](docs/security.md) for the full list.

## Repository layout

```
src/
  index.ts            entrypoint (stdio / http)
  config.ts           environment
  http.ts             Streamable HTTP, bearer auth, rate limit, sessions
  oauth.ts            MCP authorization server
  server.ts           tool registration
  jobs.ts             background jobs
  audit.ts            JSONL audit log
  vendor/pi/          pi 1.7.0 execution core (MIT)
deploy/
  frp/                tunnel install and relay setup
  nginx/              reverse proxy template
skills/pi-mcp-remote  agent skill (deployment and troubleshooting guide)
landing/              static project page and screenshots
docs/                 Gemini setup, security, screenshots
tests/                tool layer, MCP end-to-end, HTTP auth, OAuth
```

## Development

```bash
npm install
npm test        # 21 tests
npm run build   # single-file bundle in dist/
```

## Credits and license

MIT. The executor under `src/vendor/pi/` is derived from
[pi-coding-agent](https://github.com/earendil-works/pi) v1.7.0, MIT; file-level
changes are listed in [CREDITS.md](CREDITS.md).
