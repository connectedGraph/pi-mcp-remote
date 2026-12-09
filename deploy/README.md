# Deploy: local machine -> relay -> public HTTPS -> cloud LLM

```
Cloud LLM / connector
  └─ https://mcp.example.com/mcp
       │  DNS A record -> relay IP
       └─ relay (nginx, TLS, SSE unbuffered)
            └─ 127.0.0.1:18788 (frps, loopback only)
                 └─ frp tunnel (TLS + token)
                      └─ 127.0.0.1:8788 (pi-mcp-remote on your machine)
```

Two machines are involved:

- **Local machine** — runs pi-mcp-remote on `127.0.0.1:8788` and `frpc`.
- **Relay server** — a small VPS with a public IP. Runs `frps` and nginx.

The MCP server itself never binds a public interface. The tunnel and nginx are the
only public surface.

## 1. Local machine

```bash
cd pi-mcp-remote
./install.sh                      # build, generate env, systemd user service
RELAY_HOST=203.0.113.10 ./deploy/frp/install-frpc.sh
```

`install-frpc.sh` prints the frp auth token; copy it into the relay's
`/etc/frp/frps.toml`.

## 2. Relay server

```bash
sudo ./deploy/frp/relay-setup.sh  # installs frps, writes /etc/frp/frps.toml
sudo $EDITOR /etc/frp/frps.toml   # paste the token, then re-run the script
```

Open `7000/tcp` in the firewall or cloud security group. Do **not** open 18788:
it binds to loopback and is reached only by nginx.

## 3. TLS and nginx

```bash
sudo apt install nginx certbot
sudo mkdir -p /var/www/acme
sudo certbot certonly --webroot -w /var/www/acme -d mcp.example.com
sudo cp deploy/nginx/pi-mcp.conf.example /etc/nginx/conf.d/pi-mcp.conf
sudo $EDITOR /etc/nginx/conf.d/pi-mcp.conf   # replace mcp.example.com
sudo nginx -t && sudo systemctl reload nginx
```

If port 443 is already used by another service (for example a proxy that must
stay on 443), terminate TLS on `127.0.0.1:8443` instead and SNI-route the
hostname in the stream layer:

```nginx
stream {
    map $ssl_preread_server_name $backend {
        mcp.example.com   web_tls;
        default           other_tls;
    }
    upstream web_tls  { server 127.0.0.1:8443; }
    upstream other_tls { server 127.0.0.1:9443; }

    server {
        listen 443;
        proxy_pass $backend;
        ssl_preread on;
        proxy_protocol on;
    }
}
```

In that case change the `listen 443 ssl http2;` line in `pi-mcp.conf` to
`listen 127.0.0.1:8443 ssl http2 proxy_protocol;` and add
`set_real_ip_from 127.0.0.1; real_ip_header proxy_protocol;`.

## 4. DNS

Point `mcp.example.com` at the relay's public IP. Set `PI_MCP_PUBLIC_URL` in
`~/.config/pi-mcp-remote/env` to `https://mcp.example.com` and restart the
service so OAuth metadata advertises the public URL.

## 5. Verify

```bash
curl https://mcp.example.com/healthz                    # {"ok":true,...}
curl -o /dev/null -w '%{http_code}\n' -X POST https://mcp.example.com/mcp   # 401

TOKEN=$(grep '^PI_MCP_TOKEN=' ~/.config/pi-mcp-remote/env | cut -d= -f2)
curl -X POST https://mcp.example.com/mcp \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
```

A `401` without a token and an `Mcp-Session-Id` header with one means the whole
path works.

## Tunnel behaviour

`frpc` reconnects automatically. While the tunnel is down the relay's nginx
returns `502`, which connectors report as "server could not be reached". The
shipped config uses 10 s heartbeats so a dead uplink is noticed in about 30 s.
If drops are frequent, add a watchdog on the relay that restarts `frps` when
`127.0.0.1:18788` keeps refusing connections, forcing an immediate reconnect.
