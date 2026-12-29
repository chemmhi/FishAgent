import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../../shared/ui/Button';
import { InputField } from '../../../shared/ui/InputField';
import type { AccountProxySettingsController } from '../proxy-controller';

type DerpRelayMode = 'builtin' | 'external';

function stripLineBreaks(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function isIpv4Literal(value: string): boolean {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value);
}

function sanitizeHost(value: string): string {
  const cleaned = stripLineBreaks(value)
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+|[.-]+$/g, '');
  return cleaned || 'derp.example.com';
}

function sanitizeIpv4(value: string): string {
  return stripLineBreaks(value).replace(/[^0-9.]/g, '');
}

function sanitizePort(raw: string, fallback: number): number {
  const num = Number(raw.trim());
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : fallback;
}

function sanitizeCertName(value?: string): string {
  const cleaned = stripLineBreaks(value ?? '');
  return cleaned.replace(/[^a-zA-Z0-9:._-]/g, '');
}

export function buildDerpAclJson(input: {
  host: string;
  ipv4?: string;
  derpPort?: number;
  stunPort?: number;
  certName?: string;
}): string {
  const hostName = sanitizeHost(input.host);
  const explicitIpv4 = sanitizeIpv4(input.ipv4 ?? '');
  const ipv4 = explicitIpv4 || (isIpv4Literal(hostName) ? hostName : '');
  const certName = sanitizeCertName(input.certName);
  const node: Record<string, string | number> = {
    Name: '900a',
    RegionID: 900,
    HostName: hostName,
    ...(ipv4 ? { IPv4: ipv4 } : {}),
    DERPPort: input.derpPort ?? 8443,
    STUNPort: input.stunPort ?? 3478,
    ...(certName ? { CertName: certName } : {}),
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

export function TailscaleDerpGuideCard({
  controller,
  defaultExpanded = false,
  defaultMode = 'builtin',
}: {
  controller: AccountProxySettingsController;
  defaultExpanded?: boolean;
  defaultMode?: DerpRelayMode;
}) {
  const { derpServerState, derpVerifierState, tailscaleState } = controller;
  const serverStatus = derpServerState?.status ?? null;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [mode, setMode] = useState<DerpRelayMode>(defaultMode);
  const [builtinIp, setBuiltinIp] = useState(
    () => serverStatus?.publicIp ?? serverStatus?.detectedPublicIp ?? '',
  );
  const ipEditedRef = useRef(false);
  const [externalHost, setExternalHost] = useState('');
  const [externalDerpPort, setExternalDerpPort] = useState('8443');
  const [externalStunPort, setExternalStunPort] = useState('3478');
  const [externalCertName, setExternalCertName] = useState('');
  const [copiedKey, setCopiedKey] = useState<'builtin' | 'external' | null>(null);

  useEffect(() => {
    void controller.refreshDerpServerStatus?.();
  }, [controller.refreshDerpServerStatus, tailscaleState.status?.running]);

  useEffect(() => {
    const candidate = serverStatus?.publicIp ?? serverStatus?.detectedPublicIp;
    if (candidate && !ipEditedRef.current) {
      setBuiltinIp(candidate);
    }
  }, [serverStatus?.publicIp, serverStatus?.detectedPublicIp]);

  const builtinRunning = Boolean(serverStatus?.running);
  const verifierReady = Boolean(
    serverStatus?.verifierReady
    || derpVerifierState.status?.running
    || tailscaleState.status?.running,
  );
  const builtinDerpPort = serverStatus?.derpPort ?? 8443;
  const builtinStunPort = serverStatus?.stunPort ?? 3478;
  const submitting = derpServerState?.phase === 'submitting';
  const probing = Boolean(derpServerState?.probing);
  const probeResult = derpServerState?.probeResult ?? null;

  const builtinAclJson = useMemo(() => {
    if (!builtinRunning || !serverStatus?.publicIp || !serverStatus?.certName) return '';
    return buildDerpAclJson({
      host: serverStatus.publicIp,
      ipv4: serverStatus.publicIp,
      derpPort: builtinDerpPort,
      stunPort: builtinStunPort,
      certName: serverStatus.certName,
    });
  }, [builtinRunning, serverStatus?.publicIp, serverStatus?.certName, builtinDerpPort, builtinStunPort]);

  const externalAclJson = useMemo(() => buildDerpAclJson({
    host: externalHost,
    derpPort: sanitizePort(externalDerpPort, 8443),
    stunPort: sanitizePort(externalStunPort, 3478),
    certName: externalCertName,
  }), [externalHost, externalDerpPort, externalStunPort, externalCertName]);

  async function handleCopy(key: 'builtin' | 'external', text: string) {
    if (!text) return;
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
              className={`status-pill ${builtinRunning ? 'ok' : 'info'}`}
              data-testid="derp-server-status-pill"
            >
              {builtinRunning ? `本机中继运行中 · ${serverStatus?.publicIp ?? ''}` : '未开启'}
            </span>
          </div>
          <p>
            手机切 4G/5G 时若延迟偏高，可在本机一键开启专属中继（免域名、免备案、免命令行），或接入其他中继服务器。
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
          <div className="derp-mode-tabs" role="tablist" aria-label="中继节点来源">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'builtin'}
              data-testid="derp-mode-builtin"
              className={`derp-mode-tab ${mode === 'builtin' ? 'active' : ''}`}
              onClick={() => setMode('builtin')}
            >
              本机一键中继（推荐）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'external'}
              data-testid="derp-mode-external"
              className={`derp-mode-tab ${mode === 'external' ? 'active' : ''}`}
              onClick={() => setMode('external')}
            >
              使用其他服务器
            </button>
          </div>

          {mode === 'builtin' ? (
            <div className="derp-guide-steps" data-testid="derp-builtin-panel">
              <div className="derp-builtin-control">
                <InputField
                  fieldClassName="derp-guide-domain-field"
                  label="服务器公网 IPv4"
                  data-testid="derp-builtin-ip-input"
                  placeholder="例如 124.222.234.35"
                  value={builtinIp}
                  disabled={submitting || builtinRunning}
                  onChange={(event) => {
                    ipEditedRef.current = true;
                    setBuiltinIp(event.target.value);
                  }}
                />
                <div className="derp-builtin-actions">
                  {builtinRunning ? (
                    <>
                      <Button
                        variant="ghost"
                        type="button"
                        data-testid="derp-probe-button"
                        disabled={probing || submitting}
                        onClick={() => void controller.probeDerpServer?.()}
                      >
                        {probing ? '检测中…' : '检测公网端口'}
                      </Button>
                      <Button
                        variant="ghost"
                        type="button"
                        data-testid="derp-stop-button"
                        disabled={submitting}
                        onClick={() => void controller.stopDerpServer?.()}
                      >
                        {submitting ? '停止中…' : '停止中继'}
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      type="button"
                      data-testid="derp-start-button"
                      disabled={submitting || !builtinIp.trim()}
                      onClick={() => void controller.startDerpServer?.(builtinIp.trim())}
                    >
                      {submitting ? '启动中…' : '一键启动本机中继'}
                    </Button>
                  )}
                </div>
              </div>

              <p className="derp-guide-hint">
                请在云服务器防火墙放行 <strong>TCP {builtinDerpPort}</strong> 与 <strong>UDP {builtinStunPort}</strong>；内置自签证书与防白嫖校验均自动完成，无需域名与备案。
              </p>

              {builtinRunning && !verifierReady && (
                <div className="derp-guide-notice warn" data-testid="derp-verifier-missing-hint">
                  请先在上方连接任一 Tailscale 账号节点，中继才会放行您的设备（无需二次授权）。
                </div>
              )}

              {derpServerState?.error && (
                <div className="derp-guide-notice error" data-testid="derp-server-error">
                  {derpServerState.error}
                </div>
              )}

              {probeResult && (
                <div
                  className={`derp-guide-notice ${probeResult.status === 'reachable' ? 'ok' : probeResult.status === 'inconclusive' ? 'warn' : 'error'}`}
                  data-testid="derp-probe-result"
                >
                  {probeResult.message}
                </div>
              )}

              {builtinAclJson && (
                <section className="derp-guide-step" data-testid="derp-builtin-acl-card">
                  <div className="derp-guide-step-head">
                    <div className="derp-guide-step-title">
                      <span className="derp-step-badge" aria-hidden="true">✓</span>
                      <div>
                        <strong>粘贴配置到 Tailscale 控制台保存</strong>
                        <p className="derp-guide-step-desc">
                          已自动附带本机证书指纹，合并到 Access Controls 根 JSON 保存，10~30 秒后所有设备生效。
                        </p>
                      </div>
                    </div>
                    <div className="account-proxy-tailscale-actions">
                      <a
                        className="derp-guide-ext-link"
                        href="https://console.tailscale.com/admin/acls/file"
                        target="_blank"
                        rel="noreferrer"
                      >
                        打开控制台 ↗
                      </a>
                      <Button
                        variant="ghost"
                        type="button"
                        data-testid="derp-copy-acl-button"
                        onClick={() => void handleCopy('builtin', builtinAclJson)}
                      >
                        {copiedKey === 'builtin' ? '已复制' : '复制配置'}
                      </Button>
                    </div>
                  </div>
                  <pre className="derp-guide-code" data-testid="derp-acl-json-preview">{builtinAclJson}</pre>
                </section>
              )}
            </div>
          ) : (
            <div className="derp-guide-steps" data-testid="derp-external-panel">
              <div className="derp-external-grid">
                <InputField
                  label="中继服务器地址（公网 IP 或已备案域名）"
                  data-testid="derp-external-host-input"
                  placeholder="例如 124.222.234.35 或 derp.example.com"
                  value={externalHost}
                  onChange={(event) => setExternalHost(event.target.value)}
                />
                <InputField
                  label="中继端口（TCP）"
                  data-testid="derp-external-port-input"
                  type="number"
                  min={1}
                  max={65535}
                  value={externalDerpPort}
                  onChange={(event) => setExternalDerpPort(event.target.value)}
                />
                <InputField
                  label="STUN 端口（UDP）"
                  data-testid="derp-external-stun-port-input"
                  type="number"
                  min={1}
                  max={65535}
                  value={externalStunPort}
                  onChange={(event) => setExternalStunPort(event.target.value)}
                />
              </div>

              <InputField
                label="证书指纹 CertName（可选，纯 IP 自签证书时填写，域名证书留空）"
                data-testid="derp-external-certname-input"
                placeholder="例如 sha256-raw:..."
                value={externalCertName}
                onChange={(event) => setExternalCertName(event.target.value)}
              />

              <section className="derp-guide-step" data-testid="derp-external-acl-card">
                <div className="derp-guide-step-head">
                  <div className="derp-guide-step-title">
                    <span className="derp-step-badge" aria-hidden="true">1</span>
                    <div>
                      <strong>粘贴配置到 Tailscale 控制台保存</strong>
                      <p className="derp-guide-step-desc">
                        无需启动本机中继；如需在其他独立服务器搭建中继，可参考仓库 <code>deploy/tailscale-derp/README.md</code>。
                      </p>
                    </div>
                  </div>
                  <div className="account-proxy-tailscale-actions">
                    <a
                      className="derp-guide-ext-link"
                      href="https://console.tailscale.com/admin/acls/file"
                      target="_blank"
                      rel="noreferrer"
                    >
                      打开控制台 ↗
                    </a>
                    <Button
                      variant="ghost"
                      type="button"
                      data-testid="derp-external-copy-acl-button"
                      onClick={() => void handleCopy('external', externalAclJson)}
                    >
                      {copiedKey === 'external' ? '已复制' : '复制配置'}
                    </Button>
                  </div>
                </div>
                <pre className="derp-guide-code" data-testid="derp-external-acl-preview">{externalAclJson}</pre>
              </section>
            </div>
          )}
        </div>
      )}
    </article>
  );
}
