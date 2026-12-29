#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

fail() {
  printf '[tailscale-derp] ERROR: %s\n' "$*" >&2
  exit 1
}

validate_domain() {
  local value="$1"
  [[ -n "$value" && "$value" != "derp.example.com" ]] || return 1
  [[ "$value" != *".."* ]] || return 1
  [[ "$value" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$ ]]
}

validate_ipv4() {
  local value="$1"
  [[ -z "$value" ]] && return 0
  [[ "$value" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  local IFS='.'
  local o1 o2 o3 o4
  read -r o1 o2 o3 o4 <<<"$value"
  (( o1 <= 255 && o2 <= 255 && o3 <= 255 && o4 <= 255 ))
}

validate_port() {
  local value="$1"
  [[ "$value" =~ ^[0-9]+$ ]] && (( value >= 1 && value <= 65535 ))
}

upsert_env() {
  local key="$1" val="$2"
  local tmp_file=".env.$$.tmp"
  local found=0
  local line
  : > "$tmp_file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "${key}="* ]]; then
      printf '%s=%s\n' "$key" "$val" >> "$tmp_file"
      found=1
    else
      printf '%s\n' "$line" >> "$tmp_file"
    fi
  done < .env
  if (( found == 0 )); then
    printf '%s=%s\n' "$key" "$val" >> "$tmp_file"
  fi
  mv "$tmp_file" .env
}

command -v docker >/dev/null 2>&1 || fail '未检测到 docker，请先安装 Docker 与 Docker Compose 插件。'
docker compose version >/dev/null 2>&1 || fail '未检测到 docker compose 插件。'

CLI_DOMAIN=""
CLI_IPV4=""
CLI_PORT=""
CLI_STUN_PORT=""
CLI_STANDALONE=0
HAS_CLI_OPTS=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      [[ $# -ge 2 ]] || fail '--domain 需要参数'
      CLI_DOMAIN="$2"
      HAS_CLI_OPTS=1
      shift 2
      ;;
    --ipv4)
      [[ $# -ge 2 ]] || fail '--ipv4 需要参数'
      CLI_IPV4="$2"
      HAS_CLI_OPTS=1
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || fail '--port 需要参数'
      CLI_PORT="$2"
      HAS_CLI_OPTS=1
      shift 2
      ;;
    --stun-port)
      [[ $# -ge 2 ]] || fail '--stun-port 需要参数'
      CLI_STUN_PORT="$2"
      HAS_CLI_OPTS=1
      shift 2
      ;;
    --standalone)
      CLI_STANDALONE=1
      HAS_CLI_OPTS=1
      shift
      ;;
    -h|--help)
      cat <<'USAGE'
用法:
  bash deploy/tailscale-derp/setup-derp.sh --domain <已备案域名> [--port 8443] [--stun-port 3478] [--ipv4 <公网IPv4>] [--standalone]
不带参数时读取同目录 .env（不存在则从 .env.example 生成）。
USAGE
      exit 0
      ;;
    *)
      fail "未知参数: $1（使用 --help 查看用法）"
      ;;
  esac
done

# Validate CLI inputs strictly BEFORE writing .env or sourcing it.
if [[ -n "$CLI_DOMAIN" ]]; then
  validate_domain "$CLI_DOMAIN" || fail "无效的 --domain 域名（仅允许标准域名字符，不含路径或特殊符号）: ${CLI_DOMAIN}"
fi
if [[ -n "$CLI_IPV4" ]]; then
  validate_ipv4 "$CLI_IPV4" || fail "无效的 --ipv4 地址: ${CLI_IPV4}"
fi
if [[ -n "$CLI_PORT" ]]; then
  validate_port "$CLI_PORT" || fail "--port 必须为 1-65535 的整数（当前值: ${CLI_PORT}）。"
fi
if [[ -n "$CLI_STUN_PORT" ]]; then
  validate_port "$CLI_STUN_PORT" || fail "--stun-port 必须为 1-65535 的整数（当前值: ${CLI_STUN_PORT}）。"
fi

if (( HAS_CLI_OPTS == 1 )); then
  if [[ ! -f .env ]]; then
    cp .env.example .env
  fi
  [[ -n "$CLI_DOMAIN" ]] && upsert_env DERP_DOMAIN "$CLI_DOMAIN"
  [[ -n "$CLI_IPV4" ]] && upsert_env DERP_IPV4 "$CLI_IPV4"
  [[ -n "$CLI_PORT" ]] && upsert_env DERP_PORT "$CLI_PORT"
  [[ -n "$CLI_STUN_PORT" ]] && upsert_env DERP_STUN_PORT "$CLI_STUN_PORT"
  upsert_env DERP_VERIFY_CLIENTS "true"
  if (( CLI_STANDALONE == 1 )); then
    upsert_env DERP_GATEWAY_VOLUME ""
    upsert_env DERP_TAILSCALE_SOCKET ""
  fi
elif [[ ! -f .env ]]; then
  cp .env.example .env
  cat <<'EOF'
[tailscale-derp] 已根据模板创建 deploy/tailscale-derp/.env。
可直接用一行命令完成部署（推荐）：
  bash deploy/tailscale-derp/setup-derp.sh --domain your.domain.com
或编辑 .env 后再次执行：
  bash deploy/tailscale-derp/setup-derp.sh
EOF
  exit 0
fi

set -a
# shellcheck disable=SC1091
source .env
set +a

DERP_DOMAIN="${DERP_DOMAIN:-}"
DERP_IPV4="${DERP_IPV4:-}"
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

validate_domain "$DERP_DOMAIN" \
  || fail '请指定真实合法域名（--domain your.domain.com 或修改 deploy/tailscale-derp/.env 中的 DERP_DOMAIN）。'
validate_ipv4 "$DERP_IPV4" \
  || fail "DERP_IPV4 必须为合法 IPv4 地址（当前值: ${DERP_IPV4}）。"
validate_port "$DERP_PORT" \
  || fail "DERP_PORT 必须为 1-65535 的整数（当前值: ${DERP_PORT}）。"
validate_port "$DERP_STUN_PORT" \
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
    LE_DIR="/etc/letsencrypt/live/${DERP_DOMAIN}"
    if [[ -r "${LE_DIR}/fullchain.pem" && -r "${LE_DIR}/privkey.pem" ]]; then
      cp -L "${LE_DIR}/fullchain.pem" "$CRT_FILE"
      cp -L "${LE_DIR}/privkey.pem" "$KEY_FILE"
      chmod 644 "$CRT_FILE" && chmod 600 "$KEY_FILE"
    elif command -v sudo >/dev/null 2>&1 && sudo -n test -s "${LE_DIR}/fullchain.pem" && sudo -n test -s "${LE_DIR}/privkey.pem"; then
      sudo cp -L "${LE_DIR}/fullchain.pem" "$CRT_FILE"
      sudo cp -L "${LE_DIR}/privkey.pem" "$KEY_FILE"
      sudo chown "$(id -u):$(id -g)" "$CRT_FILE" "$KEY_FILE"
      chmod 644 "$CRT_FILE" && chmod 600 "$KEY_FILE"
    else
      fail "manual 证书模式缺少证书文件：请将证书放到 ${CRT_FILE} 与 ${KEY_FILE}（例如复制现有 Nginx/Certbot 的 fullchain.pem 与 privkey.pem）。"
    fi
  fi
fi

# 同机部署时自动探测 FishAgent 的 tailscale_gateway_data 卷，实现零二次授权防白嫖校验
if [[ "$DERP_VERIFY_CLIENTS" == "true" && -z "$DERP_GATEWAY_VOLUME" && -z "$DERP_TAILSCALE_SOCKET" && "$CLI_STANDALONE" != "1" ]]; then
  detected_vol="$(docker volume ls --format '{{.Name}}' 2>/dev/null | grep -E 'tailscale_gateway_data$' | head -n 1 || true)"
  if [[ -n "$detected_vol" ]]; then
    DERP_GATEWAY_VOLUME="$detected_vol"
    printf '[tailscale-derp] 已自动检测到 FishAgent 托管网关卷 %s，将复用已授权的 Tailnet 身份开启防白嫖校验。\n' "$DERP_GATEWAY_VOLUME"
  fi
fi

compose_file_args=(-f docker-compose.yml)
compose_profile_args=()
use_sidecar=0
if [[ "$DERP_VERIFY_CLIENTS" == "true" && -n "$DERP_GATEWAY_VOLUME" ]]; then
  [[ "$DERP_GATEWAY_VOLUME" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] \
    || fail "DERP_GATEWAY_VOLUME 包含非法字符（当前值: ${DERP_GATEWAY_VOLUME}）。"
  if [[ -z "$DERP_TAILSCALE_SOCKET" ]]; then
    DERP_TAILSCALE_SOCKET="/var/lib/tailscale-gateway/sockets/active-verifier.sock"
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

[tailscale-derp] 中继容器已启动！请按以下 2 步完成接入：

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
