#!/usr/bin/env bash
# Install frps on the relay server (run as root). Idempotent: keeps an existing
# config and never overwrites the auth token.
#
# usage: RELAY_PORT=7000 REMOTE_PORT=18788 ./relay-setup.sh
set -euo pipefail

FRP_VERSION="${FRP_VERSION:-0.72.0}"
RELAY_PORT="${RELAY_PORT:-7000}"
REMOTE_PORT="${REMOTE_PORT:-18788}"
PROXY_URL="${PROXY_URL:-}"

if [ "$(id -u)" -ne 0 ]; then
	echo "run as root" >&2
	exit 1
fi

if [ ! -x /usr/local/bin/frps ]; then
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
	install -m 755 "$TMP/frp_${FRP_VERSION}_linux_${FRP_ARCH}/frps" /usr/local/bin/frps
fi

mkdir -p /etc/frp
if [ ! -f /etc/frp/frps.toml ]; then
	umask 077
	cat >/etc/frp/frps.toml <<EOF
bindAddr = "0.0.0.0"
bindPort = $RELAY_PORT

auth.method = "token"
# Must match auth.token in frpc.toml on the machine running pi-mcp-remote.
auth.token = "REPLACE_WITH_THE_TOKEN_FROM_frpc.toml"

# Mapped ports listen on loopback only; public traffic goes through nginx.
proxyBindAddr = "127.0.0.1"

log.to = "/var/log/frps.log"
log.level = "info"
log.maxDays = 3
EOF
	echo "== wrote /etc/frp/frps.toml: put the frpc token in it, then rerun this script"
fi

if ! systemctl cat frps.service >/dev/null 2>&1; then
	cat >/etc/systemd/system/frps.service <<'EOF'
[Unit]
Description=frp server (pi-mcp tunnel endpoint)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/frps -c /etc/frp/frps.toml
Restart=on-failure
RestartSec=5
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
	systemctl daemon-reload
fi

systemctl enable --now frps.service
systemctl restart frps.service
sleep 1
systemctl --no-pager --lines=5 status frps.service || true
ss -lntp | grep -E ":${RELAY_PORT}|:${REMOTE_PORT}" || true
