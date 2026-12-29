#!/bin/sh
set -eu

DERP_DOMAIN="${DERP_DOMAIN:-}"
DERP_PORT="${DERP_PORT:-8443}"
DERP_STUN_PORT="${DERP_STUN_PORT:-3478}"
DERP_CERT_MODE="${DERP_CERT_MODE:-manual}"
DERP_CERT_DIR="${DERP_CERT_DIR:-/app/certs}"
DERP_VERIFY_CLIENTS="${DERP_VERIFY_CLIENTS:-false}"
DERP_TAILSCALE_SOCKET="${DERP_TAILSCALE_SOCKET:-}"
DERP_HTTP_PORT="${DERP_HTTP_PORT:--1}"

if [ -z "$DERP_DOMAIN" ]; then
  echo "[tailscale-derp] ERROR: DERP_DOMAIN is required (e.g. derp.example.com)." >&2
  exit 1
fi

set -- \
  -hostname="$DERP_DOMAIN" \
  -a=":${DERP_PORT}" \
  -http-port="$DERP_HTTP_PORT" \
  -stun \
  -stun-port="$DERP_STUN_PORT" \
  -certmode="$DERP_CERT_MODE" \
  -certdir="$DERP_CERT_DIR"

if [ "$DERP_VERIFY_CLIENTS" = "true" ]; then
  set -- "$@" -verify-clients
  if [ -n "$DERP_TAILSCALE_SOCKET" ]; then
    set -- "$@" -socket="$DERP_TAILSCALE_SOCKET"
  fi
fi

exec /usr/local/bin/derper "$@"
