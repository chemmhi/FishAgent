# FishAgent 自建 Tailscale DERP 中继站快捷部署

当你的 FishAgent 部署在**中国大陆云服务器**，且闲鱼账号使用 **Tailscale 手机出口节点** 时：
- 在 WiFi 下，服务器与手机通常可 UDP 打洞直连；
- 一旦手机切换到 **4G/5G 移动流量**，运营商严格 NAT（CGNAT）常导致直连失败，流量被迫回退到 Tailscale 官方海外中继（如美国 `lax`/`sfo`，单次往返可达 350~450ms），容易引起切网失败、长连接断开与代理超时。

本目录提供一套**开箱即用的自建私有 DERP 中继部署包**，内置可选轻量 `tailscale-auth` 校验容器，让你在自己的国内云服务器上**零宿主机额外软件安装、与闲鱼账号完全解耦**地一键启用带防白嫖校验的私有 DERP 中继。

## 1. 前置条件

1. 一台带公网 IP 的 Linux 服务器（可直接复用运行 FishAgent 的腾讯云/阿里云服务器，极低资源占用）。
2. 一个指向该服务器公网 IP 的域名（国内云机房需已备案，可直接复用主站域名并走 `8443` 端口，无需额外解析）及对应 TLS 证书。
3. 云服务器安全组 / 防火墙放行两个端口：
   - **TCP `8443`**（可改，默认避开 Nginx `443`）
   - **UDP `3478`**（STUN）

## 2. 快捷部署（推荐直接通过 FishAgent 网页设置页一键引导）

### 方式 A：同机部署（最推荐，网页内一键授权、零命令行收发链接、零额外内存）
1. 登录 FishAgent 管理后台，进入 **「系统设置 → 网络代理」**，展开底部的 **「国内自建 DERP 中继与防白嫖校验」** 卡片；
2. 在 **步骤 1** 直接完成防白嫖校验节点（`fishagent-derp-verifier`）的网页授权（支持 Auth Key 或浏览器一键授权，完全不绑定任何闲鱼账号，删除闲鱼账号不受影响）；
3. 在 **步骤 2** 填入域名与端口，一键复制生成的启动命令在服务器执行（脚本会自动通过 `DERP_GATEWAY_VOLUME` 只读挂载托管网关数据卷并指向固定 `/var/lib/tailscale-gateway/sockets/derp-verifier.sock`）；
4. 在 **步骤 3** 一键复制 `derpMap` JSON 并粘贴到 Tailscale Admin Console → Access Controls 保存即可。

### 方式 B：独立服务器部署（内置 `tailscale-auth` sidecar）

```bash
# 1. 初始化配置
bash deploy/tailscale-derp/setup-derp.sh

# 2. 编辑 deploy/tailscale-derp/.env，填入 DERP_DOMAIN（及可选 DERP_IPV4、DERP_TS_AUTHKEY）
#    若使用默认 manual 证书模式，将证书放到 ./certs/<DERP_DOMAIN>.crt 和 .key：
mkdir -p deploy/tailscale-derp/certs
cp -L /etc/letsencrypt/live/your.domain.com/fullchain.pem deploy/tailscale-derp/certs/your.domain.com.crt
cp -L /etc/letsencrypt/live/your.domain.com/privkey.pem   deploy/tailscale-derp/certs/your.domain.com.key

# 3. 再次运行脚本：自动构建并启动容器（含内置 tailscale-auth 校验节点），同时输出 Tailscale ACL JSON
bash deploy/tailscale-derp/setup-derp.sh
```

> - 若 `.env` 未填写 `DERP_TS_AUTHKEY`，脚本会自动打印一次性网页授权链接，浏览器打开确认一次即可持久化，重启不需重登。
> - 单独生成 Tailscale ACL 片段也可以随时运行：`node deploy/tailscale-derp/render-acl.mjs deploy/tailscale-derp/.env`。

## 3. 在 Tailscale 控制台启用自建中继

1. 登录 [Tailscale Admin Console → Access Controls](https://console.tailscale.com/admin/acls/file)。
2. 将脚本输出的 `"derpMap": { ... }` 字段合并到 ACL JSON 中并保存（默认 `OmitDefaultRegions: false`，会保留官方节点作为灾备，且客户端会自动优先选择延迟最低的国内自建 DERP）。
3. 稍等约 10~30 秒，所有在线节点（包括服务器 `tailscale-gateway` 和手机 Tailscale App）会自动下发新 `derpMap`，无需重启手机。

## 4. 客户端校验说明（默认已开启，防公网白嫖）

模板 `.env.example` 默认开启 `DERP_VERIFY_CLIENTS=true`，仅允许**你自己的 Tailnet 设备**通过该中继转发，公网陌生扫描或他人配置该地址会被直接拒绝：
- **默认模式（推荐，新部署最友好）**：保持 `DERP_TAILSCALE_SOCKET` 为空，`setup-derp.sh` 会自动启用 `--profile verify` 启动内置轻量 `tailscale-auth` sidecar（userspace 模式，约 15MB 内存，不修改宿主机路由、不依赖任何闲鱼账号，删除闲鱼账号不影响中继校验）。
- **高级复用模式**：若宿主机已安装 `tailscaled` 或希望复用已有容器的 socket，在 `.env` 设置 `DERP_TAILSCALE_SOCKET` 并通过 `docker-compose.override.yml` 挂载对应卷即可，此时 `setup-derp.sh` 不会启动 `tailscale-auth` sidecar。

## 5. 验证与排障

- 手机切到 4G/5G 移动流量后，在服务器检查 `tailscale-gateway` 实连状态与中继路径：
  ```bash
  docker exec xianyu-agent-prod-tailscale-gateway-1 sh -c '
    for s in /var/lib/tailscale-gateway/sockets/*.sock; do
      tailscale --socket="$s" ping -c 3 <手机TailscaleIP>
    done
  '
  ```
- 看到 `via DERP(cn)`（或已打通直连）即表示自建国内中继已生效。
- 更多账号代理与手机端保活说明，见 [账号级代理与 Tailscale 手机出口节点运维指南](../../docs/operations/account-proxy-tailscale-guide.md)。
