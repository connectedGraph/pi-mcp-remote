#!/usr/bin/env bash
# Install frpc on the machine that runs pi-mcp-remote and point it at a relay
# server running frps. Idempotent: keeps an existing config and token.
#
# usage: RELAY_HOST=203.0.113.10 [RELAY_PORT=7000] [REMOTE_PORT=18788] \
#        [PROXY_URL=http://127.0.0.1:7890] ./install-frpc.sh
set -euo pipefail

FRP_VERSION="${FRP_VERSION:-0.72.0}"
RELAY_HOST="${RELAY_HOST:?set RELAY_HOST to the relay server hostname or IP}"
RELAY_PORT="${RELAY_PORT:-7000}"
REMOTE_PORT="${REMOTE_PORT:-18788}"
PROXY_URL="${PROXY_URL:-}"

BIN_DIR="${HOME}/.local/bin"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/frp"
CONF_FILE="$CONF_DIR/frpc.toml"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_FILE="$UNIT_DIR/frpc.service"

mkdir -p "$BIN_DIR" "$CONF_DIR" "$UNIT_DIR"

if [ ! -x "$BIN_DIR/frpc" ]; then
	ARCH="$(uname -m)"
	case "$ARCH" in
		x86_64) FRP_ARCH=amd64 ;;
		aarch64|arm64) FRP_ARCH=arm64 ;;
		*) echo "unsupported arch: $ARCH" >&2; exit 1 ;;
	esac
	URL="https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_${FRP_ARCH}.tar.gz"
	TMP="$(mktemp -d)"
	trap 'rm -rf "$TMP"' EXIT
	echo "== downloading $URL"
	if [ -n "$PROXY_URL" ]; then
		curl -fL --retry 3 --proxy "$PROXY_URL" "$URL" -o "$TMP/frp.tar.gz"
	else
		curl -fL --retry 3 "$URL" -o "$TMP/frp.tar.gz"
	fi
	tar -xzf "$TMP/frp.tar.gz" -C "$TMP"
	install -m 755 "$TMP/frp_${FRP_VERSION}_linux_${FRP_ARCH}/frpc" "$BIN_DIR/frpc"
fi

if [ ! -f "$CONF_FILE" ]; then
	echo "== creating $CONF_FILE"
	umask 077
	cat >"$CONF_FILE" <<EOF
# local machine -> relay
serverAddr = "$RELAY_HOST"
serverPort = $RELAY_PORT

auth.method = "token"
auth.token = "$(openssl rand -hex 32)"

transport.tls.enable = true
# Shorter heartbeats detect a dead uplink sooner. Raise if your network is stable.
transport.heartbeatInterval = 10
transport.heartbeatTimeout = 30
transport.dialServerKeepAlive = 30

[[proxies]]
name = "pi-mcp"
type = "tcp"
localIP = "127.0.0.1"
localPort = 8788
remotePort = $REMOTE_PORT
EOF
	chmod 600 "$CONF_FILE"
	echo "== token written to $CONF_FILE; put the same token in the relay's frps.toml"
fi

cat >"$UNIT_FILE" <<EOF
[Unit]
Description=frp client (pi-mcp tunnel)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$BIN_DIR/frpc -c $CONF_FILE
Restart=always
RestartSec=3
LimitNOFILE=65535

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now frpc.service
sleep 1
systemctl --user --no-pager --lines=5 status frpc.service || true

echo
echo "next: run relay-setup.sh on $RELAY_HOST and paste this token into /etc/frp/frps.toml:"
grep '^auth.token' "$CONF_FILE" | cut -d'"' -f2
