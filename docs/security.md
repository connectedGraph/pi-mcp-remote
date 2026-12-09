# Security model

This server provides remote command execution. Treat it like an SSH endpoint that
speaks MCP: the threat model is "whoever can send a valid request can run code as
the service user".

## Boundaries

```
Internet ── 443 ──▶ nginx (only /mcp, /healthz, OAuth endpoints)
                        │
                        └── 18788 (loopback) ──▶ frps ── tunnel ──▶ frpc
                                                                    │
                                                            127.0.0.1:8788
```

- The MCP process binds `127.0.0.1` only. `PI_MCP_HOST=0.0.0.0` defeats every
  other control below.
- `frps` maps the remote port to loopback (`proxyBindAddr = "127.0.0.1"`).
- nginx exposes exactly three locations. Unknown paths return 404.

## Credentials

| Credential | Use | Rotation |
| --- | --- | --- |
| `PI_MCP_TOKEN` | Static bearer for scripts and header-capable clients | Edit env, restart |
| `PI_MCP_OAUTH_CLIENT_ID` / `_SECRET` | Manual OAuth client | Edit env, restart; re-enter in connector |
| `PI_MCP_OAUTH_PASSWORD` | Human gate on the authorization page | Edit env, restart |
| frp `auth.token` | Tunnel authentication | Change in both frpc and frps configs |

OAuth access tokens are HMAC-signed and stateless: rotating the client secret or
the static token invalidates every previously issued OAuth token, because the
signing key is derived from them.

All comparisons (bearer token, password, client secret, PKCE verifier) use
SHA-256 plus `timingSafeEqual`.

## Blast radius controls

1. **Workspace** — `PI_MCP_WORKSPACE` sets the root for relative paths. It is not
   a chroot: `bash` can still read absolute paths. To bound the blast radius,
   combine it with an OS-level user that cannot read sensitive files.
2. **Read-only mode** — `PI_MCP_READONLY=1` unregisters `bash`, `write`, and
   `edit`; only `read` and job inspection remain.
3. **Service user** — run as a dedicated account. If that account has passwordless
   sudo, an attacker has root.
4. **Rate limit** — `PI_MCP_RATE_LIMIT` (default 20 requests/second/IP) applies to
   the HTTP layer; the authorization page additionally allows 10 password attempts
   per minute per IP.
5. **Body limit** — `PI_MCP_MAX_BODY_BYTES` (default 16 MB) bounds request size;
   keep nginx `client_max_body_size` at least as large.

## Audit

Every tool call appends one JSON line to
`$PI_MCP_STATE_DIR/audit.jsonl`:

```json
{"ts":"2026-12-05T12:58:32.991Z","remote":"127.0.0.1","session":"...","tool":"bash","args":"{...}","ok":true,"ms":42}
```

Authorization-page rejections are recorded with `tool: "oauth_authorize"` and
`ok: false`, including the `client_id` and `redirect_uri` that were rejected. This
is the first place to look when a connector fails to authorize.

## Tunnel and TLS

- TLS on the tunnel (`transport.tls.enable = true`) protects the desktop-to-relay
  leg from passive observers.
- The relay's public TLS certificate is required; connectors reject plain HTTP.
- Keep the relay's OS and nginx patched; it is the only public-facing component.
- Do not expose the frp control port (7000) to the whole internet if you can
  restrict it to the controlled machine's egress address.

## Known limitations

- No per-tool authorization scopes; a valid token can call every registered tool.
- Background jobs survive service restart (`KillMode=process`); an orphaned job
  keeps running as the service user.
- The workspace setting does not sandbox `bash`; see item 1 above.
