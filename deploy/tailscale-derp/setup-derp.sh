#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

fail() {
  printf '[tailscale-derp] ERROR: %s\n' "$*" >&2
  exit 1
}

command -v docker >/dev/null 2>&1 || fail '未检测到 docker，请先安装 Docker 与 Docker Compose 插件。'
docker compose version >/dev/null 2>&1 || fail '未检测到 docker compose 插件。'

if [[ ! -f .env ]]; then
  cp .env.example .env
  cat <<'EOF'
[tailscale-derp] 已根据模板创建 deploy/tailscale-derp/.env。
请先编辑 .env，至少填写：
  1. DERP_DOMAIN（例如 derp.yourdomain.com 或复用主站域名，国内服务器需已备案域名）
  2. DERP_IPV4（可选，填写服务器公网 IPv4 可跳过客户端 DNS 解析）
  3. DERP_VERIFY_CLIENTS（默认 true 防白嫖，可填入 DERP_TS_AUTHKEY 自动登录，留空则启动后打印一次性授权链接）
  4. manual 模式下将 TLS 证书放入 ./certs/<DERP_DOMAIN>.crt 与 ./certs/<DERP_DOMAIN>.key
完成后再次执行：
  bash deploy/tailscale-derp/setup-derp.sh
EOF
  exit 0
fi

set -a
# shellcheck disable=SC1091
source .env
set +a

DERP_DOMAIN="${DERP_DOMAIN:-}"
DERP_PORT="${DERP_PORT:-8443}"
DERP_STUN_PORT="${DERP_STUN_PORT:-3478}"
DERP_CERT_MODE="${DERP_CERT_MODE:-manual}"
DERP_CERTS_HOST_DIR="${DERP_CERTS_HOST_DIR:-./certs}"
DERP_VERIFY_CLIENTS="${DERP_VERIFY_CLIENTS:-false}"
DERP_GATEWAY_VOLUME="${DERP_GATEWAY_VOLUME:-}"
DERP_TAILSCALE_SOCKET="${DERP_TAILSCALE_SOCKET:-}"
DERP_REGION_ID="${DERP_REGION_ID:-900}"
DERP_REGION_CODE="${DERP_REGION_CODE:-cn}"
DERP_REGION_NAME="${DERP_REGION_NAME:-China-SelfHosted}"
DERP_OMIT_DEFAULT_REGIONS="${DERP_OMIT_DEFAULT_REGIONS:-false}"

[[ -n "$DERP_DOMAIN" && "$DERP_DOMAIN" != "derp.example.com" ]] \
  || fail '请先在 deploy/tailscale-derp/.env 中将 DERP_DOMAIN 改为你自己的真实域名。'
[[ "$DERP_PORT" =~ ^[0-9]+$ ]] && (( DERP_PORT >= 1 && DERP_PORT <= 65535 )) \
  || fail "DERP_PORT 必须为 1-65535 的整数（当前值: ${DERP_PORT}）。"
[[ "$DERP_STUN_PORT" =~ ^[0-9]+$ ]] && (( DERP_STUN_PORT >= 1 && DERP_STUN_PORT <= 65535 )) \
  || fail "DERP_STUN_PORT 必须为 1-65535 的整数（当前值: ${DERP_STUN_PORT}）。"
[[ "$DERP_REGION_ID" =~ ^[0-9]+$ ]] && (( DERP_REGION_ID >= 900 && DERP_REGION_ID <= 999 )) \
  || fail "DERP_REGION_ID 必须为 900-999 的整数（当前值: ${DERP_REGION_ID}）。"
[[ "$DERP_OMIT_DEFAULT_REGIONS" == "true" || "$DERP_OMIT_DEFAULT_REGIONS" == "false" ]] \
  || fail "DERP_OMIT_DEFAULT_REGIONS 必须为 true 或 false（当前值: ${DERP_OMIT_DEFAULT_REGIONS}）。"
[[ "$DERP_VERIFY_CLIENTS" == "true" || "$DERP_VERIFY_CLIENTS" == "false" ]] \
  || fail "DERP_VERIFY_CLIENTS 必须为 true 或 false（当前值: ${DERP_VERIFY_CLIENTS}）。"

if [[ "$DERP_CERT_MODE" == "manual" ]]; then
  mkdir -p "$DERP_CERTS_HOST_DIR"
  CRT_FILE="${DERP_CERTS_HOST_DIR}/${DERP_DOMAIN}.crt"
  KEY_FILE="${DERP_CERTS_HOST_DIR}/${DERP_DOMAIN}.key"
  if [[ ! -s "$CRT_FILE" || ! -s "$KEY_FILE" ]]; then
    fail "manual 证书模式缺少证书文件：请将证书放到 ${CRT_FILE} 与 ${KEY_FILE}（例如复制现有 Nginx/Certbot 的 fullchain.pem 与 privkey.pem）。"
  fi
fi

compose_file_args=(-f docker-compose.yml)
compose_profile_args=()
use_sidecar=0
if [[ "$DERP_VERIFY_CLIENTS" == "true" && -n "$DERP_GATEWAY_VOLUME" ]]; then
  [[ "$DERP_GATEWAY_VOLUME" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] \
    || fail "DERP_GATEWAY_VOLUME 包含非法字符（当前值: ${DERP_GATEWAY_VOLUME}）。"
  if [[ -z "$DERP_TAILSCALE_SOCKET" ]]; then
    DERP_TAILSCALE_SOCKET="/var/lib/tailscale-gateway/sockets/derp-verifier.sock"
    export DERP_TAILSCALE_SOCKET
  fi
  cat > docker-compose.gateway-volume.yml <<EOF
services:
  tailscale-derp:
    volumes:
      - ${DERP_GATEWAY_VOLUME}:/var/lib/tailscale-gateway:ro

volumes:
  ${DERP_GATEWAY_VOLUME}:
    external: true
EOF
  compose_file_args+=(-f docker-compose.gateway-volume.yml)
elif [[ "$DERP_VERIFY_CLIENTS" == "true" && -z "$DERP_TAILSCALE_SOCKET" ]]; then
  rm -f docker-compose.gateway-volume.yml
  compose_profile_args+=(--profile verify)
  use_sidecar=1
else
  rm -f docker-compose.gateway-volume.yml
fi

docker compose "${compose_file_args[@]}" "${compose_profile_args[@]}" config --quiet
docker compose "${compose_file_args[@]}" "${compose_profile_args[@]}" up -d --build

if (( use_sidecar == 1 )); then
  printf '\n[tailscale-derp] 已启用内置客户端身份校验（tailscale-auth sidecar），正在检查登录状态...\n'
  auth_url=""
  backend_state=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    status_line="$(docker compose --profile verify exec -T tailscale-auth \
      tailscale --socket=/var/run/tailscale/tailscaled.sock status --json 2>/dev/null \
      | tr -d '\r\n' || true)"
    if grep -Eq '"BackendState"[[:space:]]*:[[:space:]]*"Running"' <<<"$status_line"; then
      backend_state="Running"
      break
    fi
    auth_url="$(printf '%s' "$status_line" | sed -n 's/.*"AuthURL"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
    if [[ -n "$auth_url" ]]; then
      break
    fi
    sleep 2
  done

  if [[ "$backend_state" == "Running" ]]; then
    printf '[tailscale-derp] tailscale-auth 已登录你的 Tailnet，DERP 客户端校验已生效。\n'
  elif [[ -n "$auth_url" ]]; then
    printf '[tailscale-derp] 请在浏览器打开以下一次性授权链接，完成 DERP 校验节点登录：\n  %s\n' "$auth_url"
  else
    printf '[tailscale-derp] tailscale-auth 正在初始化，可稍后运行以下命令查看登录状态或授权链接：\n'
    printf '  docker compose -f deploy/tailscale-derp/docker-compose.yml --profile verify logs -n 30 tailscale-auth\n'
  fi
fi

cat <<EOF

[tailscale-derp] 中继容器已启动！请按以下 3 步完成接入：

1. 云服务器安全组 / 防火墙放行以下端口：
   - TCP ${DERP_PORT}（DERP HTTPS 中继）
   - UDP ${DERP_STUN_PORT}（STUN 打洞）

2. 打开 Tailscale Admin Console → Access Controls (ACL)，将下方 derpMap 合并保存：
EOF

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

if command -v node >/dev/null 2>&1; then
  node ./render-acl.mjs ./.env
else
  IPV4_LINE=""
  if [[ -n "${DERP_IPV4:-}" ]]; then
    IPV4_LINE=$'\n          "IPv4": "'"$(json_escape "${DERP_IPV4}")"'",'
  fi
  cat <<EOF
{
  "derpMap": {
    "OmitDefaultRegions": ${DERP_OMIT_DEFAULT_REGIONS},
    "Regions": {
      "${DERP_REGION_ID}": {
        "RegionID": ${DERP_REGION_ID},
        "RegionCode": "$(json_escape "${DERP_REGION_CODE}")",
        "RegionName": "$(json_escape "${DERP_REGION_NAME}")",
        "Nodes": [
          {
            "Name": "${DERP_REGION_ID}a",
            "RegionID": ${DERP_REGION_ID},
            "HostName": "$(json_escape "${DERP_DOMAIN}")",${IPV4_LINE}
            "DERPPort": ${DERP_PORT},
            "STUNPort": ${DERP_STUN_PORT}
          }
        ]
      }
    }
  }
}
EOF
fi

cat <<'EOF'

3. 验证是否生效：
   - 在手机或任意 Tailscale 客户端运行 `tailscale netcheck`（应出现你的自定义区域低延迟节点）
   - 手机切到 4G/5G 移动流量后，在服务端执行 `tailscale ping <手机TailscaleIP>`，确认 via DERP(<你的RegionCode>) 且延迟显著下降。
EOF
