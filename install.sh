#!/usr/bin/env bash
# Idempotent installer for pi-mcp-remote (systemd user service on Linux).
#
# usage: [PUBLIC_URL=https://mcp.example.com] ./install.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/pi-mcp-remote"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/pi-mcp-remote"
ENV_FILE="$CONFIG_DIR/env"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_FILE="$UNIT_DIR/pi-mcp-remote.service"
PUBLIC_URL="${PUBLIC_URL:-}"

if ! command -v node >/dev/null 2>&1; then
	echo "node not found; install Node.js >= 22 first" >&2
	exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
	echo "node $(node -v) is too old; >= 22 required" >&2
	exit 1
fi

cd "$ROOT"
echo "== installing dependencies"
npm install --no-audit --no-fund

echo "== building"
npm run build

mkdir -p "$CONFIG_DIR" "$STATE_DIR" "$UNIT_DIR"
chmod 700 "$CONFIG_DIR" "$STATE_DIR"

if [ ! -f "$ENV_FILE" ]; then
	echo "== generating $ENV_FILE"
	umask 077
	cat >"$ENV_FILE" <<EOF
# pi-mcp-remote configuration (keep this file 600)
PI_MCP_TRANSPORT=http
PI_MCP_HOST=127.0.0.1
PI_MCP_PORT=8788
PI_MCP_PATH=/mcp
PI_MCP_WORKSPACE=$HOME
PI_MCP_TOKEN=$(openssl rand -hex 32)
PI_MCP_STATE_DIR=$STATE_DIR
PI_MCP_AUDIT=1
PI_MCP_RATE_LIMIT=20
PI_MCP_PUBLIC_URL=$PUBLIC_URL
PI_MCP_OAUTH_CLIENT_ID=pi-mcp-remote
PI_MCP_OAUTH_CLIENT_SECRET=$(openssl rand -hex 24)
PI_MCP_OAUTH_PASSWORD=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-14)
EOF
else
	echo "== keeping existing $ENV_FILE"
	if [ -n "$PUBLIC_URL" ] && ! grep -q "^PI_MCP_PUBLIC_URL=$PUBLIC_URL$" "$ENV_FILE"; then
		sed -i "s|^PI_MCP_PUBLIC_URL=.*|PI_MCP_PUBLIC_URL=$PUBLIC_URL|" "$ENV_FILE"
		echo "== updated PI_MCP_PUBLIC_URL to $PUBLIC_URL"
	fi
fi
chmod 600 "$ENV_FILE"

NODE_BIN="$(command -v node)"
cat >"$UNIT_FILE" <<EOF
[Unit]
Description=pi-mcp-remote (remote shell/file MCP server)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$ROOT
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $ROOT/dist/index.js
Restart=on-failure
RestartSec=2
# Background jobs are detached process groups; do not kill them on restart.
KillMode=process

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now pi-mcp-remote.service
systemctl --user restart pi-mcp-remote.service

sleep 1
echo "== status"
systemctl --user --no-pager --lines=5 status pi-mcp-remote.service || true
echo
echo "== smoke test"
PORT="$(grep -E '^PI_MCP_PORT=' "$ENV_FILE" | cut -d= -f2)"
curl -fsS "http://127.0.0.1:${PORT:-8788}/healthz" && echo
echo
echo "static bearer token: $(grep -E '^PI_MCP_TOKEN=' "$ENV_FILE" | cut -d= -f2)"
echo "OAuth client:        $(grep -E '^PI_MCP_OAUTH_CLIENT_ID=' "$ENV_FILE" | cut -d= -f2) / $(grep -E '^PI_MCP_OAUTH_CLIENT_SECRET=' "$ENV_FILE" | cut -d= -f2)"
echo "OAuth password:      $(grep -E '^PI_MCP_OAUTH_PASSWORD=' "$ENV_FILE" | cut -d= -f2)"
echo "env:   $ENV_FILE"
echo "log:   journalctl --user -u pi-mcp-remote -f"
