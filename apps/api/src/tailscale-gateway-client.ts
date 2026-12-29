import { AccountProxyError } from './account-proxy-policy.js';

export interface TailscaleExitNodePeer {
  id: string;
  hostName: string;
  dnsName?: string;
  ip: string;
  ips: string[];
  online: boolean;
  os: string;
  active: boolean;
}

export interface TailscaleGatewayInstanceStatus {
  gatewayConfigured: boolean;
  gatewayReachable: boolean;
  accountId: string;
  running: boolean;
  backendState: string;
  authUrl?: string;
  selfIp?: string;
  selfHostName?: string;
  selectedExitNodeIp?: string;
  selectedExitNodeName?: string;
  activeExitNodeOnline?: boolean;
  hasServerAuthKey: boolean;
  exitNodes: TailscaleExitNodePeer[];
  errorMessage?: string;
}

export interface TailscaleDerpVerifierStatus {
  gatewayConfigured: boolean;
  gatewayReachable: boolean;
  running: boolean;
  backendState: string;
  authUrl?: string;
  selfIp?: string;
  selfHostName?: string;
  selfRelay?: string;
  socketPath: string;
  sharedFromAccount?: boolean;
  hasServerAuthKey: boolean;
  errorMessage?: string;
}

export interface TailscaleDerpServerStatus {
  gatewayConfigured: boolean;
  gatewayReachable: boolean;
  running: boolean;
  enabled: boolean;
  publicIp?: string;
  detectedPublicIp?: string;
  derpPort: number;
  stunPort: number;
  certName?: string;
  certExpiresAt?: string;
  verifierReady: boolean;
  lastError?: string;
  errorMessage?: string;
}

export interface TailscaleDerpServerProbeResult {
  status: 'reachable' | 'inconclusive' | 'unreachable';
  localListening: boolean;
  publicReachable: boolean;
  certMatched: boolean;
  stunReachable?: boolean;
  latencyMs?: number;
  stunLatencyMs?: number;
  message: string;
}

export interface TailscaleGatewayConfig {
  url?: string;
  token?: string;
  proxyHost?: string;
  socksPort?: number;
}

export interface TailscaleGatewayClient {
  readonly configured: boolean;
  readonly proxyHost: string;
  readonly socksPort: number;
  readonly token: string;
  getStatus(accountId: string): Promise<TailscaleGatewayInstanceStatus>;
  ensureConnected(accountId: string, input?: {
    authKey?: string;
    exitNodeIp?: string;
    exitNodeName?: string;
    clearExitNode?: boolean;
    persist?: boolean;
  }): Promise<TailscaleGatewayInstanceStatus>;
  stopInstance(accountId: string, options?: { purgeState?: boolean }): Promise<void>;
  getDerpVerifierStatus?(): Promise<TailscaleDerpVerifierStatus>;
  ensureDerpVerifier?(input?: { authKey?: string; persist?: boolean }): Promise<TailscaleDerpVerifierStatus>;
  stopDerpVerifier?(options?: { purgeState?: boolean }): Promise<void>;
  getDerpServerStatus?(): Promise<TailscaleDerpServerStatus>;
  startDerpServer?(input: { publicIp: string }): Promise<TailscaleDerpServerStatus>;
  stopDerpServer?(): Promise<TailscaleDerpServerStatus>;
  probeDerpServer?(): Promise<TailscaleDerpServerProbeResult>;
}

export class HttpTailscaleGatewayClient implements TailscaleGatewayClient {
  readonly configured: boolean;
  readonly baseUrl: string;
  readonly token: string;
  readonly proxyHost: string;
  readonly socksPort: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: TailscaleGatewayConfig, options: { fetchImpl?: typeof fetch } = {}) {
    this.baseUrl = (config.url ?? '').trim().replace(/\/+$/, '');
    this.token = (config.token ?? '').trim();
    this.proxyHost = (config.proxyHost ?? '').trim() || 'tailscale-gateway';
    this.socksPort = Number.isInteger(config.socksPort) && (config.socksPort ?? 0) > 0 ? Number(config.socksPort) : 18091;
    this.configured = Boolean(this.baseUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getStatus(accountId: string): Promise<TailscaleGatewayInstanceStatus> {
    if (!this.configured) {
      return {
        gatewayConfigured: false,
        gatewayReachable: false,
        accountId,
        running: false,
        backendState: 'Unconfigured',
        hasServerAuthKey: false,
        exitNodes: [],
        errorMessage: '服务端未配置 TAILSCALE_GATEWAY_URL，无法使用托管 Tailscale 出口节点',
      };
    }
    try {
      const data = await this.requestJson<Omit<TailscaleGatewayInstanceStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        `/v1/instances/${encodeURIComponent(accountId)}/status`,
        { method: 'GET' },
      );
      return {
        ...data,
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      return {
        gatewayConfigured: true,
        gatewayReachable: false,
        accountId,
        running: false,
        backendState: 'Unreachable',
        hasServerAuthKey: false,
        exitNodes: [],
        errorMessage: error instanceof Error ? error.message : '无法连接 tailscale-gateway 服务',
      };
    }
  }

  async ensureConnected(accountId: string, input: {
    authKey?: string;
    exitNodeIp?: string;
    exitNodeName?: string;
    clearExitNode?: boolean;
    persist?: boolean;
  } = {}): Promise<TailscaleGatewayInstanceStatus> {
    if (!this.configured) {
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，请通过 Compose 启动 tailscale-gateway');
    }
    try {
      const data = await this.requestJson<Omit<TailscaleGatewayInstanceStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        `/v1/instances/${encodeURIComponent(accountId)}/ensure`,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(input.authKey ? { authKey: input.authKey } : {}),
            ...(input.exitNodeIp ? { exitNodeIp: input.exitNodeIp } : {}),
            ...(input.exitNodeName ? { exitNodeName: input.exitNodeName } : {}),
            ...(input.clearExitNode ? { clearExitNode: true } : {}),
            ...(input.persist !== undefined ? { persist: input.persist } : {}),
          }),
        },
        30_000,
      );
      return {
        ...data,
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      if (error instanceof AccountProxyError) throw error;
      throw new AccountProxyError(
        'ACCOUNT_PROXY_UNREACHABLE',
        `无法连接 tailscale-gateway 托管服务：${error instanceof Error ? error.message : String(error)}`,
        { statusCode: 502, retryable: true, cause: error },
      );
    }
  }

  async stopInstance(accountId: string, options: { purgeState?: boolean } = {}): Promise<void> {
    if (!this.configured) return;
    const suffix = options.purgeState ? '?purge=true' : '';
    try {
      await this.requestJson(`/v1/instances/${encodeURIComponent(accountId)}${suffix}`, { method: 'DELETE' }, 10_000);
    } catch {
      // Best-effort cleanup when switching back to direct or deleting an account.
    }
  }

  async getDerpVerifierStatus(): Promise<TailscaleDerpVerifierStatus> {
    const defaultSocketPath = '/var/lib/tailscale-gateway/sockets/active-verifier.sock';
    if (!this.configured) {
      return {
        gatewayConfigured: false,
        gatewayReachable: false,
        running: false,
        backendState: 'Unconfigured',
        socketPath: defaultSocketPath,
        hasServerAuthKey: false,
        errorMessage: '服务端未配置 TAILSCALE_GATEWAY_URL，无法托管 DERP 校验节点',
      };
    }
    try {
      const data = await this.requestJson<Omit<TailscaleDerpVerifierStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        '/v1/derp-verifier/status',
        { method: 'GET' },
      );
      return {
        ...data,
        socketPath: data.socketPath || defaultSocketPath,
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      return {
        gatewayConfigured: true,
        gatewayReachable: false,
        running: false,
        backendState: 'Unreachable',
        socketPath: defaultSocketPath,
        hasServerAuthKey: false,
        errorMessage: error instanceof Error ? error.message : '无法连接 tailscale-gateway 服务',
      };
    }
  }

  async ensureDerpVerifier(input: { authKey?: string; persist?: boolean } = {}): Promise<TailscaleDerpVerifierStatus> {
    if (!this.configured) {
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，请通过 Compose 启动 tailscale-gateway');
    }
    try {
      const data = await this.requestJson<Omit<TailscaleDerpVerifierStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        '/v1/derp-verifier/ensure',
        {
          method: 'POST',
          body: JSON.stringify({
            ...(input.authKey ? { authKey: input.authKey } : {}),
            ...(input.persist !== undefined ? { persist: input.persist } : {}),
          }),
        },
        30_000,
      );
      return {
        ...data,
        socketPath: data.socketPath || '/var/lib/tailscale-gateway/sockets/active-verifier.sock',
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      if (error instanceof AccountProxyError) throw error;
      throw new AccountProxyError(
        'ACCOUNT_PROXY_UNREACHABLE',
        `无法连接 tailscale-gateway 托管服务：${error instanceof Error ? error.message : String(error)}`,
        { statusCode: 502, retryable: true, cause: error },
      );
    }
  }

  async stopDerpVerifier(options: { purgeState?: boolean } = {}): Promise<void> {
    if (!this.configured) return;
    const suffix = options.purgeState ? '?purge=true' : '';
    try {
      await this.requestJson(`/v1/derp-verifier${suffix}`, { method: 'DELETE' }, 10_000);
    } catch {
      // Best-effort stop.
    }
  }

  async getDerpServerStatus(): Promise<TailscaleDerpServerStatus> {
    if (!this.configured) {
      return {
        gatewayConfigured: false,
        gatewayReachable: false,
        running: false,
        enabled: false,
        derpPort: 8443,
        stunPort: 3478,
        verifierReady: false,
        errorMessage: '服务端未配置 TAILSCALE_GATEWAY_URL，无法托管内置 DERP 中继',
      };
    }
    try {
      const data = await this.requestJson<Omit<TailscaleDerpServerStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        '/v1/derp-server/status',
        { method: 'GET' },
      );
      return {
        ...data,
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      return {
        gatewayConfigured: true,
        gatewayReachable: false,
        running: false,
        enabled: false,
        derpPort: 8443,
        stunPort: 3478,
        verifierReady: false,
        errorMessage: error instanceof Error ? error.message : '无法连接 tailscale-gateway 服务',
      };
    }
  }

  async startDerpServer(input: { publicIp: string }): Promise<TailscaleDerpServerStatus> {
    if (!this.configured) {
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，请通过 Compose 启动 tailscale-gateway');
    }
    try {
      const data = await this.requestJson<Omit<TailscaleDerpServerStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        '/v1/derp-server/start',
        {
          method: 'POST',
          body: JSON.stringify({ publicIp: input.publicIp }),
        },
        20_000,
      );
      return {
        ...data,
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      if (error instanceof AccountProxyError) throw error;
      throw new AccountProxyError(
        'ACCOUNT_PROXY_UNREACHABLE',
        `无法启动内置 DERP 中继：${error instanceof Error ? error.message : String(error)}`,
        { statusCode: 502, retryable: true, cause: error },
      );
    }
  }

  async stopDerpServer(): Promise<TailscaleDerpServerStatus> {
    if (!this.configured) {
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，请通过 Compose 启动 tailscale-gateway');
    }
    try {
      const data = await this.requestJson<Omit<TailscaleDerpServerStatus, 'gatewayConfigured' | 'gatewayReachable'>>(
        '/v1/derp-server/stop',
        { method: 'POST', body: '{}' },
        10_000,
      );
      return {
        ...data,
        gatewayConfigured: true,
        gatewayReachable: true,
      };
    } catch (error) {
      if (error instanceof AccountProxyError) throw error;
      throw new AccountProxyError(
        'ACCOUNT_PROXY_UNREACHABLE',
        `无法停止内置 DERP 中继：${error instanceof Error ? error.message : String(error)}`,
        { statusCode: 502, retryable: true, cause: error },
      );
    }
  }

  async probeDerpServer(): Promise<TailscaleDerpServerProbeResult> {
    if (!this.configured) {
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', '服务端未启用 tailscale-gateway 托管服务，请通过 Compose 启动 tailscale-gateway');
    }
    try {
      return await this.requestJson<TailscaleDerpServerProbeResult>(
        '/v1/derp-server/probe',
        { method: 'POST', body: '{}' },
        15_000,
      );
    } catch (error) {
      if (error instanceof AccountProxyError) throw error;
      throw new AccountProxyError(
        'ACCOUNT_PROXY_UNREACHABLE',
        `无法探测内置 DERP 端口：${error instanceof Error ? error.message : String(error)}`,
        { statusCode: 502, retryable: true, cause: error },
      );
    }
  }

  private async requestJson<T>(pathname: string, init: RequestInit, timeoutMs = 15_000): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { 'x-gateway-token': this.token } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text };
    }
    if (!response.ok) {
      const message = typeof (parsed as { error?: unknown })?.error === 'string'
        ? String((parsed as { error?: unknown }).error)
        : `tailscale-gateway 返回 HTTP ${response.status}`;
      if (response.status >= 400 && response.status < 500) {
        throw new AccountProxyError('ACCOUNT_PROXY_CONFIG_INVALID', message, { statusCode: response.status, retryable: false });
      }
      throw new AccountProxyError('ACCOUNT_PROXY_UNREACHABLE', message, { statusCode: 502, retryable: response.status >= 500 });
    }
    return parsed as T;
  }
}
