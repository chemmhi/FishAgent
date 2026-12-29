import { useEffect, useMemo, useState } from 'react';
import { Button } from '../../../shared/ui/Button';
import { InputField } from '../../../shared/ui/InputField';
import type { AccountProxySettingsController } from '../proxy-controller';

function defaultDomainFromLocation(): string {
  if (typeof window === 'undefined') return '';
  const host = window.location.hostname.trim().toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || /^(\d+\.){3}\d+$/.test(host) || host.includes(':')) {
    return '';
  }
  return host;
}

function sanitizePort(raw: string, fallback: number): number {
  const num = Number(raw.trim());
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : fallback;
}

function stripLineBreaks(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeDomain(value: string): string {
  const cleaned = stripLineBreaks(value).toLowerCase().replace(/[^a-z0-9.-]/g, '').replace(/\.{2,}/g, '.').replace(/^[.-]+|[.-]+$/g, '');
  return cleaned || 'derp.yourdomain.com';
}

function shellQuote(value: string): string {
  return `'${stripLineBreaks(value).replace(/'/g, `'\\''`)}'`;
}

export function buildDerpAclJson(input: {
  domain: string;
  ipv4: string;
  derpPort: number;
  stunPort: number;
  regionCode: string;
  regionName: string;
}): string {
  const hostName = sanitizeDomain(input.domain);
  const ipv4 = stripLineBreaks(input.ipv4);
  const node: Record<string, string | number> = {
    Name: '900a',
    RegionID: 900,
    HostName: hostName,
    ...(ipv4 ? { IPv4: ipv4 } : {}),
    DERPPort: input.derpPort,
    STUNPort: input.stunPort,
  };
  return JSON.stringify({
    derpMap: {
      OmitDefaultRegions: false,
      Regions: {
        '900': {
          RegionID: 900,
          RegionCode: stripLineBreaks(input.regionCode) || 'cn',
          RegionName: stripLineBreaks(input.regionName) || 'China-SelfHosted',
          Nodes: [node],
        },
      },
    },
  }, null, 2);
}

export function buildServerDeployCommand(input: {
  domain: string;
  ipv4: string;
  derpPort: number;
  stunPort: number;
  regionCode: string;
  regionName: string;
  gatewayVolume: string;
  socketPath: string;
}): string {
  const domain = sanitizeDomain(input.domain);
  const ipv4 = stripLineBreaks(input.ipv4);
  const regionCode = stripLineBreaks(input.regionCode) || 'cn';
  const regionName = stripLineBreaks(input.regionName) || 'China-SelfHosted';
  const gatewayVolume = stripLineBreaks(input.gatewayVolume);
  const socketPath = gatewayVolume
    ? (stripLineBreaks(input.socketPath) || '/var/lib/tailscale-gateway/sockets/derp-verifier.sock')
    : '';
  return [
    'cd /home/ubuntu/xianyu-agent-prod/deploy/tailscale-derp',
    'cat > .env <<\'EOF\'',
    `DERP_DOMAIN=${shellQuote(domain)}`,
    `DERP_IPV4=${ipv4 ? shellQuote(ipv4) : ''}`,
    `DERP_PORT=${input.derpPort}`,
    `DERP_STUN_PORT=${input.stunPort}`,
    'DERP_CERT_MODE=manual',
    'DERP_HTTP_PORT=-1',
    'DERP_CERTS_HOST_DIR=./certs',
    'DERP_VERIFY_CLIENTS=true',
    `DERP_GATEWAY_VOLUME=${gatewayVolume ? shellQuote(gatewayVolume) : ''}`,
    `DERP_TAILSCALE_SOCKET=${socketPath ? shellQuote(socketPath) : ''}`,
    'DERP_REGION_ID=900',
    `DERP_REGION_CODE=${shellQuote(regionCode)}`,
    `DERP_REGION_NAME=${shellQuote(regionName)}`,
    'DERP_OMIT_DEFAULT_REGIONS=false',
    'EOF',
    'mkdir -p certs',
    `sudo cp -L ${shellQuote(`/etc/letsencrypt/live/${domain}/fullchain.pem`)} ${shellQuote(`certs/${domain}.crt`)}`,
    `sudo cp -L ${shellQuote(`/etc/letsencrypt/live/${domain}/privkey.pem`)} ${shellQuote(`certs/${domain}.key`)}`,
    'bash ./setup-derp.sh',
  ].join('\n');
}

export function TailscaleDerpGuideCard({
  controller,
  defaultExpanded = false,
}: {
  controller: AccountProxySettingsController;
  defaultExpanded?: boolean;
}) {
  const { derpVerifierState } = controller;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [authKey, setAuthKey] = useState('');
  const [domain, setDomain] = useState(() => defaultDomainFromLocation());
  const [ipv4, setIpv4] = useState('');
  const [derpPort, setDerpPort] = useState('8443');
  const [stunPort, setStunPort] = useState('3478');
  const [regionCode, setRegionCode] = useState('cn');
  const [regionName, setRegionName] = useState('China-SelfHosted');
  const [gatewayVolume, setGatewayVolume] = useState('xianyu-agent-prod_tailscale_gateway_data');
  const [copiedKey, setCopiedKey] = useState<'cmd' | 'acl' | null>(null);

  useEffect(() => {
    void controller.refreshDerpVerifierStatus();
  }, [controller.refreshDerpVerifierStatus]);

  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);

  // Auto-poll while waiting for interactive Tailscale web authorization.
  useEffect(() => {
    const status = derpVerifierState.status;
    if (!status?.gatewayReachable || status.running || !status.authUrl) return;
    const timer = window.setInterval(() => {
      void controller.refreshDerpVerifierStatus();
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [
    controller.refreshDerpVerifierStatus,
    derpVerifierState.status?.gatewayReachable,
    derpVerifierState.status?.running,
    derpVerifierState.status?.authUrl,
  ]);

  const status = derpVerifierState.status;
  const parsedDerpPort = sanitizePort(derpPort, 8443);
  const parsedStunPort = sanitizePort(stunPort, 3478);
  const socketPath = status?.socketPath || '/var/lib/tailscale-gateway/sockets/derp-verifier.sock';

  const deployCommand = useMemo(() => buildServerDeployCommand({
    domain,
    ipv4,
    derpPort: parsedDerpPort,
    stunPort: parsedStunPort,
    regionCode,
    regionName,
    gatewayVolume,
    socketPath,
  }), [domain, ipv4, parsedDerpPort, parsedStunPort, regionCode, regionName, gatewayVolume, socketPath]);

  const aclJson = useMemo(() => buildDerpAclJson({
    domain,
    ipv4,
    derpPort: parsedDerpPort,
    stunPort: parsedStunPort,
    regionCode,
    regionName,
  }), [domain, ipv4, parsedDerpPort, parsedStunPort, regionCode, regionName]);

  async function handleConnect(useAuthKey: boolean) {
    const result = await controller.connectDerpVerifier(useAuthKey ? authKey.trim() || undefined : undefined);
    if (result?.running) setAuthKey('');
  }

  async function handleCopy(key: 'cmd' | 'acl', text: string) {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2_500);
    } catch {
      setCopiedKey(null);
    }
  }

  const statusTone = status?.running ? 'ok' : status?.authUrl ? 'warn' : status && !status.gatewayReachable ? 'danger' : 'info';
  const statusLabel = derpVerifierState.phase === 'connecting'
    ? '正在授权校验节点…'
    : status?.running
      ? `防白嫖校验已就绪${status.selfIp ? ` · ${status.selfIp}` : ''}`
      : status?.authUrl
        ? '等待浏览器确认授权'
        : status && !status.gatewayReachable
          ? '托管网关未连通'
          : '未启用防白嫖校验';

  return (
    <article className="card panel derp-guide-card" data-testid="tailscale-derp-guide-card">
      <div className="derp-guide-header">
        <div className="derp-guide-title">
          <div className="derp-guide-title-row">
            <h3>国内自建 DERP 中继与防白嫖校验（强烈推荐）</h3>
            <span className={`status-pill ${statusTone}`} data-testid="derp-verifier-status-pill">{statusLabel}</span>
          </div>
          <p>
            手机切到 4G/5G 移动网络时易回退海外官方中继（~400ms 延迟导致切网超时）。在此完成网页授权并按 3 步部署国内私有中继，可将延迟降至几十毫秒且自动拦截公网陌生白嫖节点。
          </p>
        </div>
        <Button
          variant="ghost"
          type="button"
          data-testid="derp-guide-toggle"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起部署引导' : '展开部署引导'}
        </Button>
      </div>

      {expanded && (
        <div className="derp-guide-steps">
          <section className="derp-guide-step" data-testid="derp-guide-step-1">
            <div className="derp-guide-step-head">
              <strong>步骤 1 · 网页一键授权防白嫖校验节点（与闲鱼账号完全解耦）</strong>
              <div className="account-proxy-tailscale-actions">
                <Button
                  variant="ghost"
                  type="button"
                  data-testid="derp-verifier-refresh-button"
                  disabled={derpVerifierState.phase === 'loading' || derpVerifierState.phase === 'connecting'}
                  onClick={() => void controller.refreshDerpVerifierStatus()}
                >
                  刷新状态
                </Button>
                {status?.running && (
                  <Button
                    variant="ghost"
                    type="button"
                    data-testid="derp-verifier-disconnect-button"
                    disabled={derpVerifierState.phase === 'connecting'}
                    onClick={() => void controller.disconnectDerpVerifier(true)}
                  >
                    重新授权
                  </Button>
                )}
              </div>
            </div>
            <p className="derp-guide-step-desc">
              该节点（<code>fishagent-derp-verifier</code>）仅用于核验连入自建 DERP 的设备是否属于你的 Tailnet，不绑定任何闲鱼账号，删除闲鱼账号也不影响中继校验。
            </p>

            {status?.running ? (
              <div className="derp-guide-ready-box" data-testid="derp-verifier-ready-box">
                <span>节点已在线：<code>{status.selfHostName ?? 'fishagent-derp-verifier'}</code>（{status.selfIp ?? '已接入'}）</span>
                <span>固定校验 Socket：<code>{socketPath}</code></span>
              </div>
            ) : (
              <div className="derp-guide-auth-form">
                <InputField
                  label="Tailscale Auth Key（可选，留空可直接点右侧生成网页授权链接）"
                  data-testid="derp-verifier-authkey-input"
                  type="password"
                  autoComplete="off"
                  placeholder="输入 tskey-auth-...（可复用与账号接入相同的 Reusable Auth Key）"
                  value={authKey}
                  onChange={(event) => setAuthKey(event.target.value)}
                />
                <div className="account-proxy-tailscale-connect-row">
                  <Button
                    variant="primary"
                    type="button"
                    data-testid="derp-verifier-connect-key-button"
                    disabled={derpVerifierState.phase === 'connecting' || !authKey.trim()}
                    onClick={() => void handleConnect(true)}
                  >
                    {derpVerifierState.phase === 'connecting' ? '授权中…' : '使用 Auth Key 自动授权'}
                  </Button>
                  <Button
                    variant="ghost"
                    type="button"
                    data-testid="derp-verifier-connect-web-button"
                    disabled={derpVerifierState.phase === 'connecting'}
                    onClick={() => void handleConnect(false)}
                  >
                    无 Key 时生成网页授权链接
                  </Button>
                </div>
                {derpVerifierState.error && (
                  <div className="account-proxy-notice warn" role="alert">
                    <strong>校验节点状态提示</strong>
                    <span>{derpVerifierState.error}</span>
                  </div>
                )}
                {status?.authUrl && (
                  <div className="account-proxy-auth-url" role="status" data-testid="derp-verifier-auth-url-box">
                    <span>请在新标签页打开下方链接完成一次 Tailscale 授权，确认后本页面将自动刷新为「防白嫖校验已就绪」：</span>
                    <a href={status.authUrl} target="_blank" rel="noreferrer">{status.authUrl}</a>
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="derp-guide-step" data-testid="derp-guide-step-2">
            <div className="derp-guide-step-head">
              <strong>步骤 2 · 放行安全组端口并在服务器启动中继容器</strong>
              <Button
                variant="ghost"
                type="button"
                data-testid="derp-copy-cmd-button"
                onClick={() => void handleCopy('cmd', deployCommand)}
              >
                {copiedKey === 'cmd' ? '已复制启动命令' : '复制启动命令'}
              </Button>
            </div>
            <p className="derp-guide-step-desc">
              请先在云服务器控制台（防火墙 / 安全组入站规则）放行 <strong>TCP {parsedDerpPort}</strong> 与 <strong>UDP {parsedStunPort}</strong>。可直接复用当前主站已备案域名并走 {parsedDerpPort} 端口，与 Nginx 443 零冲突。
            </p>
            <div className="settings-form-grid derp-guide-inputs">
              <InputField
                label="中继域名（已备案）"
                data-testid="derp-domain-input"
                placeholder="例如 xy.example.com 或 derp.example.com"
                value={domain}
                onChange={(event) => setDomain(event.target.value)}
              />
              <InputField
                label="服务器公网 IPv4（可选）"
                data-testid="derp-ipv4-input"
                placeholder="填写后 ACL 可跳过客户端 DNS 解析"
                value={ipv4}
                onChange={(event) => setIpv4(event.target.value)}
              />
              <InputField
                label="DERP HTTPS 端口（TCP）"
                data-testid="derp-port-input"
                type="number"
                min={1}
                max={65535}
                value={derpPort}
                onChange={(event) => setDerpPort(event.target.value)}
              />
              <InputField
                label="STUN 端口（UDP）"
                data-testid="derp-stun-port-input"
                type="number"
                min={1}
                max={65535}
                value={stunPort}
                onChange={(event) => setStunPort(event.target.value)}
              />
              <InputField
                label="区域代号"
                data-testid="derp-region-code-input"
                placeholder="例如 cn"
                value={regionCode}
                onChange={(event) => setRegionCode(event.target.value)}
              />
              <InputField
                label="区域名称"
                data-testid="derp-region-name-input"
                placeholder="例如 China-SelfHosted"
                value={regionName}
                onChange={(event) => setRegionName(event.target.value)}
              />
              <InputField
                fieldClassName="full"
                label="托管网关数据卷名（默认匹配标准生产部署，独立服务器部署可留空）"
                data-testid="derp-volume-input"
                value={gatewayVolume}
                onChange={(event) => setGatewayVolume(event.target.value)}
              />
            </div>
            <pre className="derp-guide-code" data-testid="derp-deploy-command-preview">{deployCommand}</pre>
          </section>

          <section className="derp-guide-step" data-testid="derp-guide-step-3">
            <div className="derp-guide-step-head">
              <strong>步骤 3 · 将下方 derpMap 粘贴到 Tailscale Access Controls 保存</strong>
              <div className="account-proxy-tailscale-actions">
                <a
                  className="derp-guide-ext-link"
                  href="https://login.tailscale.com/admin/acls"
                  target="_blank"
                  rel="noreferrer"
                >
                  打开 Tailscale ACL 控制台 ↗
                </a>
                <Button
                  variant="ghost"
                  type="button"
                  data-testid="derp-copy-acl-button"
                  onClick={() => void handleCopy('acl', aclJson)}
                >
                  {copiedKey === 'acl' ? '已复制 ACL JSON' : '复制 ACL JSON'}
                </Button>
              </div>
            </div>
            <p className="derp-guide-step-desc">
              将下方 <code>derpMap</code> 合并粘贴到 ACL 根 JSON 对象并保存，10~30 秒后所有设备自动生效。手机切换 4G/5G 后点击上方「测试连通性并查看出口 IP」即可验证。
            </p>
            <pre className="derp-guide-code" data-testid="derp-acl-json-preview">{aclJson}</pre>
          </section>
        </div>
      )}
    </article>
  );
}
