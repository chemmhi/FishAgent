# FishAgent 自建 Tailscale DERP 中继站快捷部署

当你的 FishAgent 部署在**中国大陆云服务器**，且闲鱼账号使用 **Tailscale 手机出口节点** 时：
- 在 WiFi 下，服务器与手机通常可 UDP 打洞直连；
- 一旦手机切换到 **4G/5G 移动流量**，运营商严格 NAT（CGNAT）常导致直连失败，流量被迫回退到 Tailscale 官方海外中继（如美国 `lax`/`sfo`，单次往返可达 350~450ms），容易引起切网失败、长连接断开与代理超时。

本目录提供一套**开箱即用的自建私有 DERP 中继部署包**，让你把中继建在自己的国内云服务器上，移动流量下手机 → 服务器一跳直达（通常 20~50ms）。

## 1. 前置条件

1. 一台带公网 IP 的 Linux 服务器（可直接复用运行 FishAgent 的腾讯云/阿里云服务器，极低资源占用）。
2. 一个指向该服务器公网 IP 的域名（国内云机房需已备案，例如复用主域名下的子域名 `derp.yourdomain.com`）及对应 TLS 证书。
3. 云服务器安全组放行两个端口：
   - **TCP `8443`**（可改，避免与 Nginx `443` 冲突）
   - **UDP `3478`**（STUN）

## 2. 快捷部署（3 步完成）

```bash
# 1. 初始化配置
bash deploy/tailscale-derp/setup-derp.sh

# 2. 编辑 deploy/tailscale-derp/.env，填入你的 DERP_DOMAIN（及可选 DERP_IPV4）
#    若使用默认 manual 证书模式，将证书放到 ./certs/<DERP_DOMAIN>.crt 和 .key：
mkdir -p deploy/tailscale-derp/certs
cp /etc/letsencrypt/live/derp.yourdomain.com/fullchain.pem deploy/tailscale-derp/certs/derp.yourdomain.com.crt
cp /etc/letsencrypt/live/derp.yourdomain.com/privkey.pem   deploy/tailscale-derp/certs/derp.yourdomain.com.key

# 3. 再次运行脚本：自动构建并启动容器，同时输出可直接粘贴的 Tailscale ACL JSON
bash deploy/tailscale-derp/setup-derp.sh
```

> 单独生成 Tailscale ACL 片段也可以随时运行：`node deploy/tailscale-derp/render-acl.mjs deploy/tailscale-derp/.env`。

## 3. 在 Tailscale 控制台启用自建中继

1. 登录 [Tailscale Admin Console → Access Controls](https://login.tailscale.com/admin/acls)。
2. 将脚本输出的 `"derpMap": { ... }` 字段合并到 ACL JSON 中并保存（默认 `OmitDefaultRegions: false`，会保留官方节点作为灾备，且客户端会自动优先选择延迟最低的国内自建 DERP）。
3. 稍等约 10~30 秒，所有在线节点（包括服务器 `tailscale-gateway` 和手机 Tailscale App）会自动下发新 `derpMap`，无需重启手机。

## 4. 安全建议：开启客户端校验防止公网白嫖

默认 `DERP_VERIFY_CLIENTS=false` 便于快速首跑验证；**正式长期运行强烈建议开启校验**：
1. 在宿主机安装并登录同一个 Tailnet 的 `tailscaled`（生成 `/var/run/tailscale/tailscaled.sock`）；
2. 在 `deploy/tailscale-derp/docker-compose.yml` 取消挂载 `/var/run/tailscale:/var/run/tailscale:ro` 的注释（挂载父目录可避免宿主机 `tailscaled` 重启后 socket 失效）；
3. 将 `.env` 中的 `DERP_VERIFY_CLIENTS` 改为 `true`，再执行 `docker compose -f deploy/tailscale-derp/docker-compose.yml up -d --force-recreate`。

## 5. 验证与排障

- 手机切到 4G/5G 移动流量后，在服务器检查 `tailscale-gateway` 实连状态与中继路径：
  ```bash
  docker exec xianyu-agent-prod-tailscale-gateway-1 sh -c '
    for s in /var/lib/tailscale-gateway/sockets/*.sock; do
      tailscale --socket="$s" ping -c 3 <手机TailscaleIP>
    done
  '
  ```
- 看到 `via DERP(cn)` 且延迟降至几十毫秒即表示自建国内中继已生效。
- 更多账号代理与手机端保活说明，见 [账号级代理与 Tailscale 手机出口节点运维指南](../../docs/operations/account-proxy-tailscale-guide.md)。
