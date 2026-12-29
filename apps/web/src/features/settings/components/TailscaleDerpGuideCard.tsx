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

function stripLineBreaks(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeDomain(value: string): string {
  const cleaned = stripLineBreaks(value).toLowerCase().replace(/[^a-z0-9.-]/g, '').replace(/\.{2,}/g, '.').replace(/^[.-]+|[.-]+$/g, '');
  return cleaned || 'derp.yourdomain.com';
}

function sanitizeIpv4(value: string): string {
  return stripLineBreaks(value).replace(/[^0-9.]/g, '');
}

function sanitizePort(raw: string, fallback: number): number {
  const num = Number(raw.trim());
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : fallback;
}

function shellQuote(value: string): string {
  return `'${stripLineBreaks(value).replace(/'/g, `'\\''`)}'`;
}

export function buildDerpAclJson(input: {
  domain: string;
  ipv4?: string;
  derpPort?: number;
  stunPort?: number;
}): string {
  const hostName = sanitizeDomain(input.domain);
  const ipv4 = sanitizeIpv4(input.ipv4 ?? '');
  const node: Record<string, string | number> = {
    Name: '900a',
    RegionID: 900,
    HostName: hostName,
    ...(ipv4 ? { IPv4: ipv4 } : {}),
    DERPPort: input.derpPort ?? 8443,
    STUNPort: input.stunPort ?? 3478,
  };
  return JSON.stringify({
    derpMap: {
      OmitDefaultRegions: false,
      Regions: {
        '900': {
          RegionID: 900,
          RegionCode: 'cn',
          RegionName: 'China-SelfHosted',
          Nodes: [node],
        },
      },
    },
  }, null, 2);
}

export function buildServerDeployCommand(input: {
  domain: string;
  ipv4?: string;
  derpPort?: number;
  stunPort?: number;
}): string {
  const domain = sanitizeDomain(input.domain);
  const ipv4 = sanitizeIpv4(input.ipv4 ?? '');
  const derpPort = input.derpPort ?? 8443;
  const stunPort = input.stunPort ?? 3478;
  const parts = ['bash deploy/tailscale-derp/setup-derp.sh', '--domain', shellQuote(domain)];
  if (derpPort !== 8443) parts.push('--port', String(derpPort));
  if (stunPort !== 3478) parts.push('--stun-port', String(stunPort));
  if (ipv4) parts.push('--ipv4', shellQuote(ipv4));
  return parts.join(' ');
}

export function TailscaleDerpGuideCard({
  controller,
  defaultExpanded = false,
}: {
  controller: AccountProxySettingsController;
  defaultExpanded?: boolean;
}) {
  const { derpVerifierState, tailscaleState } = controller;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [domain, setDomain] = useState(() => defaultDomainFromLocation());
  const [ipv4, setIpv4] = useState('');
  const [derpPort, setDerpPort] = useState('8443');
  const [stunPort, setStunPort] = useState('3478');
  const [copiedKey, setCopiedKey] = useState<'cmd' | 'acl' | null>(null);

  useEffect(() => {
    void controller.refreshDerpVerifierStatus();
  }, [controller.refreshDerpVerifierStatus, tailscaleState.status?.running]);

  const verifierRunning = Boolean(derpVerifierState.status?.running || tailscaleState.status?.running);
  const parsedDerpPort = sanitizePort(derpPort, 8443);
  const parsedStunPort = sanitizePort(stunPort, 3478);

  const deployCommand = useMemo(() => buildServerDeployCommand({
    domain,
    ipv4,
    derpPort: parsedDerpPort,
    stunPort: parsedStunPort,
  }), [domain, ipv4, parsedDerpPort, parsedStunPort]);

  const aclJson = useMemo(() => buildDerpAclJson({
    domain,
    ipv4,
    derpPort: parsedDerpPort,
    stunPort: parsedStunPort,
  }), [domain, ipv4, parsedDerpPort, parsedStunPort]);

  async function handleCopy(key: 'cmd' | 'acl', text: string) {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2_200);
    } catch {
      setCopiedKey(null);
    }
  }

  return (
    <article className="card panel derp-guide-card" data-testid="tailscale-derp-guide-card">
      <div className="derp-guide-header">
        <div className="derp-guide-title">
          <div className="derp-guide-title-row">
            <h3>国内 4G/5G 移动流量加速（可选）</h3>
            <span
              className={`status-pill ${verifierRunning ? 'ok' : 'info'}`}
              data-testid="derp-verifier-status-pill"
            >
              {verifierRunning ? '防白嫖校验已自动就绪' : '接入 Tailnet 后自动开启防白嫖'}
            </span>
          </div>
          <p>
            手机切 4G/5G 时若延迟偏高，可将本机设为专属中继节点。直接复用上方已授权的 Tailnet 身份，无需二次授权。
          </p>
        </div>
        <Button
          variant="ghost"
          type="button"
          data-testid="derp-guide-toggle"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起' : '展开配置'}
        </Button>
      </div>

      {expanded && (
        <div className="derp-guide-body">
          <div className="derp-guide-domain-bar">
            <InputField
              fieldClassName="derp-guide-domain-field"
              label="服务器域名（已备案，可直接复用当前主站域名）"
              data-testid="derp-domain-input"
              placeholder="例如 xy.example.com"
              value={domain}
              onChange={(event) => setDomain(event.target.value)}
            />
            <button
              type="button"
              className="derp-guide-adv-toggle"
              data-testid="derp-advanced-toggle"
              onClick={() => setShowAdvanced((prev) => !prev)}
            >
              {showAdvanced ? '收起高级选项' : '自定义端口 / IP'}
            </button>
          </div>

          {showAdvanced && (
            <div className="derp-guide-adv-grid" data-testid="derp-advanced-fields">
              <InputField
                label="公网 IPv4（可选）"
                data-testid="derp-ipv4-input"
                placeholder="留空自动解析域名"
                value={ipv4}
                onChange={(event) => setIpv4(event.target.value)}
              />
              <InputField
                label="中继端口（TCP）"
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
            </div>
          )}

          <div className="derp-guide-steps">
            <section className="derp-guide-step" data-testid="derp-guide-step-1">
              <div className="derp-guide-step-head">
                <div className="derp-guide-step-title">
                  <span className="derp-step-badge" aria-hidden="true">1</span>
                  <div>
                    <strong>放行端口并在服务器启动中继</strong>
                    <p className="derp-guide-step-desc">
                      在云服务器防火墙放行 <strong>TCP {parsedDerpPort}</strong> 与 <strong>UDP {parsedStunPort}</strong>，然后在项目根目录执行：
                    </p>
                  </div>
                </div>
                <Button
                  variant="ghost"
                  type="button"
                  data-testid="derp-copy-cmd-button"
                  onClick={() => void handleCopy('cmd', deployCommand)}
                >
                  {copiedKey === 'cmd' ? '已复制' : '复制命令'}
                </Button>
              </div>
              <pre className="derp-guide-code derp-guide-cmd" data-testid="derp-deploy-command-preview">{deployCommand}</pre>
            </section>

            <section className="derp-guide-step" data-testid="derp-guide-step-2">
              <div className="derp-guide-step-head">
                <div className="derp-guide-step-title">
                  <span className="derp-step-badge" aria-hidden="true">2</span>
                  <div>
                    <strong>粘贴配置到 Tailscale 控制台保存</strong>
                    <p className="derp-guide-step-desc">
                      合并到 Access Controls 根 JSON 保存，10~30 秒后所有设备自动生效。
                    </p>
                  </div>
                </div>
                <div className="account-proxy-tailscale-actions">
                  <a
                    className="derp-guide-ext-link"
                    href="https://login.tailscale.com/admin/acls"
                    target="_blank"
                    rel="noreferrer"
                  >
                    打开控制台 ↗
                  </a>
                  <Button
                    variant="ghost"
                    type="button"
                    data-testid="derp-copy-acl-button"
                    onClick={() => void handleCopy('acl', aclJson)}
                  >
                    {copiedKey === 'acl' ? '已复制' : '复制配置'}
                  </Button>
                </div>
              </div>
              <pre className="derp-guide-code" data-testid="derp-acl-json-preview">{aclJson}</pre>
            </section>
          </div>
        </div>
      )}
    </article>
  );
}
