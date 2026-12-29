import type {
  AccountProxyConfigVM,
  AccountProxyMode,
  AccountProxyProtocol,
  AccountProxySaveInput,
  AccountProxyTestInput,
  AccountProxyTestResultVM,
  TailscaleConnectInput,
  TailscaleDerpServerProbeResultVM,
  TailscaleDerpServerStatusVM,
  TailscaleDerpVerifierStatusVM,
  TailscaleGatewayStatusVM,
} from './types';

interface Transport {
  get<T>(path: string): Promise<T>;
  post?<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  patch?<T>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
}

interface ApiEnvelope<T> {
  success: boolean;
  data: T | null;
  message?: string | null;
  error?: { code?: string };
}

function unwrap<T>(payload: T | ApiEnvelope<T>): T {
  if (payload && typeof payload === 'object' && 'success' in payload && 'data' in payload) {
    const envelope = payload as ApiEnvelope<T>;
    if (!envelope.success || envelope.data === null) {
      throw new Error(envelope.message ?? envelope.error?.code ?? 'ACCOUNT_PROXY_REQUEST_FAILED');
    }
    return envelope.data;
  }
  return payload as T;
}

function idempotency(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface AccountProxyApi {
  get(accountId: string): Promise<AccountProxyConfigVM>;
  save(input: AccountProxySaveInput): Promise<AccountProxyConfigVM>;
  test(input: AccountProxyTestInput): Promise<AccountProxyTestResultVM>;
  getTailscaleStatus?(accountId: string): Promise<TailscaleGatewayStatusVM>;
  connectTailscale?(input: TailscaleConnectInput): Promise<TailscaleGatewayStatusVM>;
  disconnectTailscale?(accountId: string, purgeState?: boolean): Promise<{ stopped: boolean }>;
  getDerpVerifierStatus?(): Promise<TailscaleDerpVerifierStatusVM>;
  connectDerpVerifier?(authKey?: string): Promise<TailscaleDerpVerifierStatusVM>;
  disconnectDerpVerifier?(purgeState?: boolean): Promise<{ stopped: boolean }>;
  getDerpServerStatus?(): Promise<TailscaleDerpServerStatusVM>;
  startDerpServer?(publicIp: string): Promise<TailscaleDerpServerStatusVM>;
  stopDerpServer?(): Promise<TailscaleDerpServerStatusVM>;
  probeDerpServer?(): Promise<TailscaleDerpServerProbeResultVM>;
}

export function createAccountProxyApi(transport: Transport): AccountProxyApi {
  return {
    async get(accountId) {
      return unwrap(
        await transport.get<AccountProxyConfigVM | ApiEnvelope<AccountProxyConfigVM>>(
          `/api/v1/accounts/${encodeURIComponent(accountId)}/proxy`,
        ),
      );
    },
    async save(input) {
      if (!transport.patch) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      const { accountId, ...body } = input;
      return unwrap(
        await transport.patch<AccountProxyConfigVM | ApiEnvelope<AccountProxyConfigVM>>(
          `/api/v1/accounts/${encodeURIComponent(accountId)}/proxy`,
          body,
          { headers: { 'Idempotency-Key': idempotency('account-proxy-save') } },
        ),
      );
    },
    async test(input) {
      if (!transport.post) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      const { accountId, ...body } = input;
      return unwrap(
        await transport.post<AccountProxyTestResultVM | ApiEnvelope<AccountProxyTestResultVM>>(
          `/api/v1/accounts/${encodeURIComponent(accountId)}/proxy/test`,
          body,
        ),
      );
    },
    async getTailscaleStatus(accountId) {
      return unwrap(
        await transport.get<TailscaleGatewayStatusVM | ApiEnvelope<TailscaleGatewayStatusVM>>(
          `/api/v1/accounts/${encodeURIComponent(accountId)}/proxy/tailscale/status`,
        ),
      );
    },
    async connectTailscale(input) {
      if (!transport.post) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      const { accountId, ...body } = input;
      return unwrap(
        await transport.post<TailscaleGatewayStatusVM | ApiEnvelope<TailscaleGatewayStatusVM>>(
          `/api/v1/accounts/${encodeURIComponent(accountId)}/proxy/tailscale/connect`,
          body,
        ),
      );
    },
    async disconnectTailscale(accountId, purgeState = false) {
      if (!transport.post) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      return unwrap(
        await transport.post<{ stopped: boolean } | ApiEnvelope<{ stopped: boolean }>>(
          `/api/v1/accounts/${encodeURIComponent(accountId)}/proxy/tailscale/disconnect`,
          { purgeState },
        ),
      );
    },
    async getDerpVerifierStatus() {
      return unwrap(
        await transport.get<TailscaleDerpVerifierStatusVM | ApiEnvelope<TailscaleDerpVerifierStatusVM>>(
          '/api/v1/settings/tailscale-derp/verifier',
        ),
      );
    },
    async connectDerpVerifier(authKey) {
      if (!transport.post) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      return unwrap(
        await transport.post<TailscaleDerpVerifierStatusVM | ApiEnvelope<TailscaleDerpVerifierStatusVM>>(
          '/api/v1/settings/tailscale-derp/verifier/connect',
          authKey ? { authKey } : {},
        ),
      );
    },
    async disconnectDerpVerifier(purgeState = false) {
      if (!transport.post) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      return unwrap(
        await transport.post<{ stopped: boolean } | ApiEnvelope<{ stopped: boolean }>>(
          '/api/v1/settings/tailscale-derp/verifier/disconnect',
          { purgeState },
        ),
      );
    },
    async getDerpServerStatus() {
      return unwrap(
        await transport.get<TailscaleDerpServerStatusVM | ApiEnvelope<TailscaleDerpServerStatusVM>>(
          '/api/v1/settings/tailscale-derp/server',
        ),
      );
    },
    async startDerpServer(publicIp) {
      if (!transport.post) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      return unwrap(
        await transport.post<TailscaleDerpServerStatusVM | ApiEnvelope<TailscaleDerpServerStatusVM>>(
          '/api/v1/settings/tailscale-derp/server/start',
          { publicIp },
        ),
      );
    },
    async stopDerpServer() {
      if (!transport.post) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      return unwrap(
        await transport.post<TailscaleDerpServerStatusVM | ApiEnvelope<TailscaleDerpServerStatusVM>>(
          '/api/v1/settings/tailscale-derp/server/stop',
          {},
        ),
      );
    },
    async probeDerpServer() {
      if (!transport.post) throw new Error('ACCOUNT_PROXY_MUTATION_UNAVAILABLE');
      return unwrap(
        await transport.post<TailscaleDerpServerProbeResultVM | ApiEnvelope<TailscaleDerpServerProbeResultVM>>(
          '/api/v1/settings/tailscale-derp/server/probe',
          {},
        ),
      );
    },
  };
}

export function createMockAccountProxyApi(): AccountProxyApi {
  const configs = new Map<string, AccountProxyConfigVM>();
  return {
    async get(accountId) {
      return configs.get(accountId) ?? {
        accountId,
        mode: 'direct',
        hasPassword: false,
        failClosed: true,
        configVersion: 1,
        sharedEndpointAccountCount: 0,
      };
    },
    async save(input) {
      const existing = configs.get(input.accountId);
      const mode: AccountProxyMode = input.mode;
      const next: AccountProxyConfigVM = {
        accountId: input.accountId,
        mode,
        ...(mode === 'proxy' ? {
          protocol: (input.protocol ?? 'socks5h') as AccountProxyProtocol,
          host: input.host?.trim(),
          port: input.port,
          username: input.username?.trim() || undefined,
          hasPassword: input.clearPassword ? false : Boolean(input.password?.trim() || existing?.hasPassword),
        } : mode === 'tailscale_exit_node' ? {
          exitNodeIp: input.exitNodeIp?.trim(),
          exitNodeName: input.exitNodeName?.trim() || undefined,
          hasPassword: false,
        } : {
          hasPassword: false,
        }),
        failClosed: true,
        configVersion: (existing?.configVersion ?? 1) + 1,
        sharedEndpointAccountCount: 0,
        updatedAt: new Date().toISOString(),
      };
      configs.set(input.accountId, next);
      return next;
    },
    async test(input) {
      return {
        ok: true,
        mode: input.mode ?? 'proxy',
        endpoint: input.mode === 'tailscale_exit_node'
          ? (input.exitNodeIp ? `tailscale://${input.exitNodeName || input.exitNodeIp}` : undefined)
          : (input.host && input.port ? `${input.protocol ?? 'socks5h'}://${input.host}:${input.port}` : undefined),
        exitIp: '203.0.113.10',
        latencyMs: 42,
        xianyuReachable: true,
        checkedAt: new Date().toISOString(),
      };
    },
    async getTailscaleStatus(accountId) {
      return {
        gatewayConfigured: true,
        gatewayReachable: true,
        accountId,
        running: false,
        backendState: 'NotStarted',
        hasServerAuthKey: false,
        exitNodes: [],
      };
    },
    async connectTailscale(input) {
      return {
        gatewayConfigured: true,
        gatewayReachable: true,
        accountId: input.accountId,
        running: Boolean(input.authKey),
        backendState: input.authKey ? 'Running' : 'NeedsLogin',
        authUrl: input.authKey ? undefined : 'https://login.tailscale.com/a/mock-demo',
        selfIp: input.authKey ? '100.88.0.10' : undefined,
        hasServerAuthKey: false,
        exitNodes: input.authKey ? [{
          id: 'mock-phone',
          hostName: 'ace-3',
          ip: '100.115.48.3',
          ips: ['100.115.48.3'],
          online: true,
          os: 'android',
          active: input.exitNodeIp === '100.115.48.3',
        }] : [],
      };
    },
    async disconnectTailscale() {
      return { stopped: true };
    },
    async getDerpVerifierStatus() {
      return {
        gatewayConfigured: true,
        gatewayReachable: true,
        running: false,
        backendState: 'NotStarted',
        selfHostName: 'fishagent-derp-verifier',
        socketPath: '/var/lib/tailscale-gateway/sockets/active-verifier.sock',
        hasServerAuthKey: false,
      };
    },
    async connectDerpVerifier(authKey) {
      return {
        gatewayConfigured: true,
        gatewayReachable: true,
        running: Boolean(authKey),
        backendState: authKey ? 'Running' : 'NeedsLogin',
        authUrl: authKey ? undefined : 'https://login.tailscale.com/a/mock-derp-verifier',
        selfIp: authKey ? '100.88.0.20' : undefined,
        selfHostName: 'fishagent-derp-verifier',
        socketPath: '/var/lib/tailscale-gateway/sockets/active-verifier.sock',
        hasServerAuthKey: false,
      };
    },
    async disconnectDerpVerifier() {
      return { stopped: true };
    },
    async getDerpServerStatus() {
      return {
        gatewayConfigured: true,
        gatewayReachable: true,
        running: false,
        enabled: false,
        detectedPublicIp: '124.222.234.35',
        derpPort: 8443,
        stunPort: 3478,
        verifierReady: true,
      };
    },
    async startDerpServer(publicIp) {
      return {
        gatewayConfigured: true,
        gatewayReachable: true,
        running: true,
        enabled: true,
        publicIp,
        derpPort: 8443,
        stunPort: 3478,
        certName: `sha256-raw:${'a'.repeat(64)}`,
        certExpiresAt: '2027-12-29T00:00:00.000Z',
        verifierReady: true,
      };
    },
    async stopDerpServer() {
      return {
        gatewayConfigured: true,
        gatewayReachable: true,
        running: false,
        enabled: false,
        publicIp: '124.222.234.35',
        derpPort: 8443,
        stunPort: 3478,
        verifierReady: true,
      };
    },
    async probeDerpServer() {
      return {
        status: 'reachable',
        localListening: true,
        publicReachable: true,
        certMatched: true,
        stunReachable: true,
        latencyMs: 18,
        stunLatencyMs: 6,
        message: '公网端口 TCP 8443（18 ms）与 UDP 3478 STUN（6 ms）均已放行，且证书指纹一致。',
      };
    },
  };
}
