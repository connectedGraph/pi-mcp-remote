---
name: pi-mcp-remote
description: Explain, configure, and troubleshoot pi-mcp-remote — a remote MCP server that exposes pi's bash/read/write/edit tools plus background jobs so a cloud LLM (Gemini web, Claude connectors, or a custom client) can operate a personal computer through a tunnel. Use when the user asks how to connect Gemini or another connector to their computer, how to deploy the MCP server, why a connector reports "server could not be reached", why OAuth returns "client_id or redirect_uri 无效", or how to run long commands remotely.
---

# pi-mcp-remote

Remote MCP server built on pi's execution core. The repository is
https://github.com/connectedGraph/pi-mcp-remote (source, README, deploy scripts,
and the skill live there). Upstream engine: https://github.com/earendil-works/pi (MIT).

## What it is

A single Node process that exposes MCP tools over Streamable HTTP:

| Tool | Purpose |
| --- | --- |
| `bash` | Run a command with cwd, timeout (default 120 s, max 600 s), or `background: true` |
| `read` | Read text by line range or return images inline |
| `write` | Write a file, creating parent directories |
| `edit` | Exact multi-block edits with unique-match validation, BOM/CRLF preserved |
| `job_output` / `job_list` / `job_kill` | Follow, list, and stop background jobs |

The execution layer is pi's own code (process groups, output tail-truncation,
per-file write queue), vendored 1:1 with UI dependencies removed. See CREDITS.md
in the repository.

## Architecture

```
Cloud LLM / connector
  └─ https://mcp.example.com/mcp      nginx: TLS + SSE unbuffered
       └─ 127.0.0.1:18788             frps on a relay VPS (loopback only)
            └─ frp tunnel             TLS + token
                 └─ 127.0.0.1:8788   pi-mcp-remote on the user's machine
```

The MCP process only listens on loopback. Public access exists only through the
relay's nginx, which is the security boundary.

## Connecting an existing deployment

Ask for the public URL and the credentials from `~/.config/pi-mcp-remote/env`
on the host machine (`PI_MCP_TOKEN`, `PI_MCP_OAUTH_CLIENT_ID`,
`PI_MCP_OAUTH_CLIENT_SECRET`, `PI_MCP_OAUTH_PASSWORD`).

- Custom client / Claude Code: send `Authorization: Bearer <PI_MCP_TOKEN>`.
- Gemini web connector: add `https://mcp.example.com/mcp`, then either let it
  discover OAuth or fill Client ID / Client secret under Additional settings.
  The browser authorization page asks for `PI_MCP_OAUTH_PASSWORD`.
- Gemini's path in the UI: Settings → Task settings → enable "Network access for
  remote computer" (the sandbox network switch), then Settings → Developer Mode →
  "Create new" → paste the MCP server URL (and OAuth fields if shown).
- The server accepts either the configured client ID or the client secret in the
  `client_id` field, because some Gemini builds send the secret there.

## Deploying from scratch

1. On the host: `./install.sh` (Node >= 22, builds, creates env, starts a
   systemd user service on `127.0.0.1:8788`).
2. `RELAY_HOST=<vps-ip> ./deploy/frp/install-frpc.sh`; copy the printed token.
3. On the relay VPS: `sudo ./deploy/frp/relay-setup.sh`, paste the token into
   `/etc/frp/frps.toml`, open port 7000.
4. Issue a certificate and install `deploy/nginx/pi-mcp.conf.example` as
   `/etc/nginx/conf.d/pi-mcp.conf`; replace the hostname.
5. DNS A record for the hostname → relay IP. Set `PI_MCP_PUBLIC_URL` in the env
   file and restart the service.

Full details: `deploy/README.md` in the repository.

## Troubleshooting

**"The MCP server could not be reached"**
Check the relay's nginx access log. If the probe got `502`, the frp tunnel was
down at that moment (frpc reconnects on its own). Verify with
`curl https://<host>/healthz`. The shipped frpc config uses 10 s heartbeats; a
dead uplink is detected in about 30 s. Retry the connector after the tunnel is up.

**Authorization page says "client_id 或 redirect_uri 无效"**
The client sent an unknown `client_id`. Check the relay log for the exact
`/authorize` query. The server accepts the configured client ID or the configured
client secret; anything else is rejected. Re-enter the credentials in the
connector, delete and re-add the app if it cached a bad client.

**Tool calls time out**
A synchronous `bash` call runs at most 600 s. Use `background: true` for builds,
downloads, or test suites, then `job_output` with `wait_seconds`.

**Security**
`bash` is equivalent to handing over the machine. Keep `PI_MCP_WORKSPACE` scoped,
leave `PI_MCP_READONLY=1` when write access is unnecessary, never bind `0.0.0.0`,
and review `~/.local/state/pi-mcp-remote/audit.jsonl`.
