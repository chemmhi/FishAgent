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
  1. DERP_DOMAIN（例如 derp.yourdomain.com，国内服务器需已备案域名）
  2. DERP_IPV4（可选，填写服务器公网 IPv4 可跳过客户端 DNS 解析）
  3. manual 模式下将 TLS 证书放入 ./certs/<DERP_DOMAIN>.crt 与 ./certs/<DERP_DOMAIN>.key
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

if [[ "$DERP_CERT_MODE" == "manual" ]]; then
  mkdir -p "$DERP_CERTS_HOST_DIR"
  CRT_FILE="${DERP_CERTS_HOST_DIR}/${DERP_DOMAIN}.crt"
  KEY_FILE="${DERP_CERTS_HOST_DIR}/${DERP_DOMAIN}.key"
  if [[ ! -s "$CRT_FILE" || ! -s "$KEY_FILE" ]]; then
    fail "manual 证书模式缺少证书文件：请将证书放到 ${CRT_FILE} 与 ${KEY_FILE}（例如复制现有 Nginx/Certbot 的 fullchain.pem 与 privkey.pem）。"
  fi
fi

docker compose config --quiet
docker compose up -d --build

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
   - 手机切到 4G/5G 移动流量后，在服务端执行 `tailscale ping <手机TailscaleIP>`，确认 via DERP(<你的RegionCode>) 且延迟降至几十毫秒。
EOF
