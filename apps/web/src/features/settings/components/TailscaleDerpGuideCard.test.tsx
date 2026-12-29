import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildDerpAclJson, TailscaleDerpGuideCard } from './TailscaleDerpGuideCard';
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
    derpServerState: {
      phase: 'ready',
      status: {
        gatewayConfigured: true,
        gatewayReachable: true,
        running: false,
        enabled: false,
        detectedPublicIp: '124.222.234.35',
        derpPort: 8443,
        stunPort: 3478,
        verifierReady: true,
      },
      probing: false,
      probeResult: null,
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
    refreshDerpServerStatus: vi.fn(async () => null),
    startDerpServer: vi.fn(async () => null),
    stopDerpServer: vi.fn(async () => null),
    probeDerpServer: vi.fn(async () => null),
    ...overrides,
  };
}

describe('TailscaleDerpGuideCard', () => {
  it('is collapsed by default and reflects running status badge', () => {
    const html = renderToStaticMarkup(
      <TailscaleDerpGuideCard
        controller={makeController({
          derpServerState: {
            phase: 'ready',
            probing: false,
            probeResult: null,
            error: null,
            status: {
              gatewayConfigured: true,
              gatewayReachable: true,
              running: true,
              enabled: true,
              publicIp: '124.222.234.35',
              derpPort: 8443,
              stunPort: 3478,
              certName: `sha256-raw:${'a'.repeat(64)}`,
              verifierReady: true,
            },
          },
        })}
      />,
    );
    expect(html).toContain('国内 4G/5G 移动流量加速（可选）');
    expect(html).toContain('本机中继运行中 · 124.222.234.35');
    expect(html).toContain('展开配置');
    expect(html).not.toContain('derp-builtin-panel');
  });

  it('renders zero-SSH built-in mode with one-click start when stopped', () => {
    const html = renderToStaticMarkup(
      <TailscaleDerpGuideCard controller={makeController()} defaultExpanded />,
    );
    expect(html).toContain('本机一键中继（推荐）');
    expect(html).toContain('使用其他服务器');
    expect(html).toContain('一键启动本机中继');
    expect(html).toContain('124.222.234.35');
    expect(html).not.toContain('setup-derp.sh');
    expect(html).not.toContain('托管网关数据卷名');
  });

  it('renders CertName ACL JSON, probe result, and missing-verifier hint when running without Tailnet', () => {
    const certName = `sha256-raw:${'b'.repeat(64)}`;
    const html = renderToStaticMarkup(
      <TailscaleDerpGuideCard
        defaultExpanded
        controller={makeController({
          derpServerState: {
            phase: 'ready',
            probing: false,
            error: null,
            probeResult: {
              status: 'inconclusive',
              localListening: true,
              publicReachable: false,
              certMatched: true,
              message: '本机中继已正常监听，但服务器自身回环探测公网 IP 超时',
            },
            status: {
              gatewayConfigured: true,
              gatewayReachable: true,
              running: true,
              enabled: true,
              publicIp: '124.222.234.35',
              derpPort: 8443,
              stunPort: 3478,
              certName,
              verifierReady: false,
            },
          },
        })}
      />,
    );
    expect(html).toContain('检测公网端口');
    expect(html).toContain('停止中继');
    expect(html).toContain(certName);
    expect(html).toContain('请先在上方连接任一 Tailscale 账号节点');
    expect(html).toContain('本机中继已正常监听');
    expect(html).toContain('https://console.tailscale.com/admin/acls/file');
  });

  it('supports external DERP server mode with optional CertName', () => {
    const html = renderToStaticMarkup(
      <TailscaleDerpGuideCard controller={makeController()} defaultExpanded defaultMode="external" />,
    );
    expect(html).toContain('derp-external-panel');
    expect(html).toContain('中继服务器地址（公网 IP 或已备案域名）');
    expect(html).toContain('证书指纹 CertName');
    expect(html).toContain('deploy/tailscale-derp/README.md');

    const aclWithCert = JSON.parse(buildDerpAclJson({
      host: '124.222.234.35',
      derpPort: 8443,
      stunPort: 3478,
      certName: `sha256-raw:${'c'.repeat(64)}`,
    }));
    expect(aclWithCert.derpMap.Regions['900'].Nodes[0].HostName).toBe('124.222.234.35');
    expect(aclWithCert.derpMap.Regions['900'].Nodes[0].IPv4).toBe('124.222.234.35');
    expect(aclWithCert.derpMap.Regions['900'].Nodes[0].CertName).toBe(`sha256-raw:${'c'.repeat(64)}`);

    const aclDomain = JSON.parse(buildDerpAclJson({
      host: 'xy.chemhi.top',
      derpPort: 8443,
      stunPort: 3478,
    }));
    expect(aclDomain.derpMap.Regions['900'].Nodes[0].HostName).toBe('xy.chemhi.top');
    expect(aclDomain.derpMap.Regions['900'].Nodes[0].IPv4).toBeUndefined();
    expect(aclDomain.derpMap.Regions['900'].Nodes[0].CertName).toBeUndefined();
  });
});
