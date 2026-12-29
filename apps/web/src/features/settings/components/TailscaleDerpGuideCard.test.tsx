import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildDerpAclJson, buildServerDeployCommand, TailscaleDerpGuideCard } from './TailscaleDerpGuideCard';
import type { AccountProxySettingsController } from '../proxy-controller';

function makeController(overrides: Partial<AccountProxySettingsController> = {}): AccountProxySettingsController {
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
        socketPath: '/var/lib/tailscale-gateway/sockets/active-verifier.sock',
        hasServerAuthKey: false,
      },
      error: null,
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
    ...overrides,
  };
}

describe('TailscaleDerpGuideCard', () => {
  it('is collapsed by default and shows auto-ready badge once Tailnet is connected above', () => {
    const html = renderToStaticMarkup(
      <TailscaleDerpGuideCard
        controller={makeController({
          tailscaleState: {
            phase: 'ready',
            error: null,
            status: {
              gatewayConfigured: true,
              gatewayReachable: true,
              accountId: 'acc-1',
              running: true,
              backendState: 'Running',
              selfIp: '100.65.210.68',
              hasServerAuthKey: false,
              exitNodes: [],
            },
          },
        })}
      />,
    );
    expect(html).toContain('国内 4G/5G 移动流量加速（可选）');
    expect(html).toContain('防白嫖校验已自动就绪');
    expect(html).toContain('展开配置');
    expect(html).not.toContain('derp-guide-step-1');
  });

  it('renders minimalist 2-step guide without second auth, volume name, or region jargon', () => {
    const html = renderToStaticMarkup(
      <TailscaleDerpGuideCard controller={makeController()} defaultExpanded />,
    );
    expect(html).toContain('放行端口并在服务器启动中继');
    expect(html).toContain('粘贴配置到 Tailscale 控制台保存');
    expect(html).toContain('bash deploy/tailscale-derp/setup-derp.sh --domain');
    expect(html).not.toContain('托管网关数据卷名');
    expect(html).not.toContain('区域代号');
    expect(html).not.toContain('区域名称');
    expect(html).not.toContain('使用 Auth Key 自动授权');
  });

  it('builds safe single-line command and valid ACL JSON with custom ports/IPv4', () => {
    const cmd = buildServerDeployCommand({
      domain: 'xy.chemhi.top; rm -rf /',
      ipv4: '124.222.234.35',
      derpPort: 9443,
      stunPort: 3478,
    });
    expect(cmd).toBe("bash deploy/tailscale-derp/setup-derp.sh --domain 'xy.chemhi.toprm-rf' --port 9443 --ipv4 '124.222.234.35'");

    const acl = JSON.parse(buildDerpAclJson({ domain: 'xy.chemhi.top', derpPort: 8443, stunPort: 3478 }));
    expect(acl.derpMap.Regions['900'].RegionCode).toBe('cn');
    expect(acl.derpMap.Regions['900'].Nodes[0].HostName).toBe('xy.chemhi.top');
  });
});
