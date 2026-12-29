import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildServerDeployCommand, TailscaleDerpGuideCard } from './TailscaleDerpGuideCard';
import type { AccountProxySettingsController } from '../proxy-controller';

function makeController(overrides: Partial<AccountProxySettingsController['derpVerifierState']> = {}): AccountProxySettingsController {
  return {
    state: { phase: 'success', data: null, error: null },
    testState: { phase: 'idle', result: null, error: null },
    tailscaleState: { phase: 'idle', status: null, error: null },
    derpVerifierState: {
      phase: 'ready',
      status: {
        gatewayConfigured: true,
        gatewayReachable: true,
        running: false,
        backendState: 'NotStarted',
        selfHostName: 'fishagent-derp-verifier',
        socketPath: '/var/lib/tailscale-gateway/sockets/derp-verifier.sock',
        hasServerAuthKey: false,
      },
      error: null,
      ...overrides,
    },
    reload: vi.fn(async () => undefined),
    save: vi.fn(async () => undefined),
    test: vi.fn(async () => null),
    clearTest: vi.fn(),
    refreshTailscaleStatus: vi.fn(async () => null),
    connectTailscale: vi.fn(async () => null),
    disconnectTailscale: vi.fn(async () => undefined),
    refreshDerpVerifierStatus: vi.fn(async () => null),
    connectDerpVerifier: vi.fn(async () => null),
    disconnectDerpVerifier: vi.fn(async () => undefined),
  };
}

describe('TailscaleDerpGuideCard', () => {
  it('renders 3-step self-hosted DERP guide with web authorization controls when not yet connected', () => {
    const html = renderToStaticMarkup(
      <TailscaleDerpGuideCard controller={makeController()} defaultExpanded />,
    );
    expect(html).toContain('国内自建 DERP 中继与防白嫖校验');
    expect(html).toContain('步骤 1 · 网页一键授权防白嫖校验节点');
    expect(html).toContain('使用 Auth Key 自动授权');
    expect(html).toContain('无 Key 时生成网页授权链接');
    expect(html).toContain('步骤 2 · 放行安全组端口并在服务器启动中继容器');
    expect(html).toContain('DERP_GATEWAY_VOLUME=&#x27;xianyu-agent-prod_tailscale_gateway_data&#x27;');
    expect(html).toContain('DERP_TAILSCALE_SOCKET=&#x27;/var/lib/tailscale-gateway/sockets/derp-verifier.sock&#x27;');
    expect(html).toContain('步骤 3 · 将下方 derpMap 粘贴到 Tailscale Access Controls 保存');
    expect(html).toContain('&quot;DERPPort&quot;: 8443');
    expect(html).toContain('&quot;STUNPort&quot;: 3478');
  });

  it('supports standalone mode when gatewayVolume is cleared and safely quotes shell values', () => {
    const standalone = buildServerDeployCommand({
      domain: 'derp.example.com; rm -rf /',
      ipv4: '124.222.234.35',
      derpPort: 8443,
      stunPort: 3478,
      regionCode: 'cn',
      regionName: "China East's $(whoami)",
      gatewayVolume: '   ',
      socketPath: '/var/lib/tailscale-gateway/sockets/derp-verifier.sock',
    });
    expect(standalone).toContain('DERP_GATEWAY_VOLUME=\n');
    expect(standalone).toContain('DERP_TAILSCALE_SOCKET=\n');
    expect(standalone).toContain("DERP_DOMAIN='derp.example.comrm-rf'");
    expect(standalone).toContain("DERP_REGION_NAME='China East'\\''s $(whoami)'");
    expect(standalone).toContain("sudo cp -L '/etc/letsencrypt/live/derp.example.comrm-rf/fullchain.pem' 'certs/derp.example.comrm-rf.crt'");
  });

  it('renders ready badge, Tailscale IP, and fixed socket path when verifier is running', () => {
    const html = renderToStaticMarkup(
      <TailscaleDerpGuideCard
        controller={makeController({
          status: {
            gatewayConfigured: true,
            gatewayReachable: true,
            running: true,
            backendState: 'Running',
            selfIp: '100.88.0.20',
            selfHostName: 'fishagent-derp-verifier',
            socketPath: '/var/lib/tailscale-gateway/sockets/derp-verifier.sock',
            hasServerAuthKey: false,
          },
        })}
        defaultExpanded
      />,
    );
    expect(html).toContain('防白嫖校验已就绪 · 100.88.0.20');
    expect(html).toContain('/var/lib/tailscale-gateway/sockets/derp-verifier.sock');
    expect(html).toContain('重新授权');
  });
});
