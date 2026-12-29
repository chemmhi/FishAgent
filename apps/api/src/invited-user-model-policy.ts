import { isIP } from 'node:net';
import type { Store } from './domain.js';
import { ServiceError } from './services.js';

const INTERNAL_HOSTNAMES = new Set([
  'localhost',
  'postgres',
  'postgresql',
  'redis',
  'minio',
  'object-storage',
  'api',
  'worker',
  'web',
  'tailscale-gateway',
  'metadata',
  'metadata.google.internal',
  'metadata.google.com',
  'instance-data',
]);

function isPrivateOrReservedIpv4(hostname: string): boolean {
  const parts = hostname.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && b >= 18 && b <= 19) ||
    a >= 224
  );
}

function isPrivateOrReservedIpv6(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (
    normalized === '::' ||
    normalized === '::1' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  ) {
    return true;
  }
  const dottedMapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u);
  if (dottedMapped) return isPrivateOrReservedIpv4(dottedMapped[1]);
  const hexMapped = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u);
  if (hexMapped) {
    const hi = Number.parseInt(hexMapped[1], 16);
    const lo = Number.parseInt(hexMapped[2], 16);
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateOrReservedIpv4(ipv4);
  }
  return false;
}

function isDisallowedInternalHost(rawHostname: string): boolean {
  const hostname = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/g, '');
  if (!hostname) return true;
  if (
    INTERNAL_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.lan')
  ) {
    return true;
  }
  const version = isIP(hostname);
  if (version === 4) return isPrivateOrReservedIpv4(hostname);
  if (version === 6) return isPrivateOrReservedIpv6(hostname);
  return false;
}

/**
 * Invited users can freely configure any public HTTP(S) model API endpoint.
 * Internal/loopback/metadata addresses remain blocked for SSRF protection,
 * and operators may optionally restrict origins via INVITED_USER_MODEL_ORIGINS.
 */
export class InvitedUserModelPolicy {
  private readonly origins?: Set<string>;
  constructor(private readonly store: Store, origins = process.env.INVITED_USER_MODEL_ORIGINS ?? '') {
    const configured = origins.split(',').map((value) => value.trim()).filter(Boolean);
    this.origins = configured.length > 0
      ? new Set(configured.map((value) => {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
          throw new Error('INVITED_USER_MODEL_ORIGINS must contain valid HTTP(S) origins');
        }
        return url.origin;
      }))
      : undefined;
  }
  async restricted(adminId: string, config: { baseUrl: string; probeUrl?: string }): Promise<boolean> {
    const actor = await this.store.findAdminById(adminId);
    if (actor?.role === 'admin' && actor.status === 'active') return false;
    if (!actor || actor.status !== 'active') throw new ServiceError(403, 'FORBIDDEN', '用户不可用');
    this.assertUrl(config.baseUrl);
    if (config.probeUrl) this.assertUrl(config.probeUrl);
    return true;
  }
  private assertUrl(value: string): void {
    let url: URL;
    try { url = new URL(value); } catch { throw new ServiceError(422, 'MODEL_ORIGIN_NOT_ALLOWED', '请输入有效的模型服务地址'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new ServiceError(403, 'MODEL_ORIGIN_NOT_ALLOWED', '模型服务地址协议或格式不受支持');
    }
    if (isDisallowedInternalHost(url.hostname)) {
      throw new ServiceError(403, 'MODEL_ORIGIN_NOT_ALLOWED', '模型服务地址不能指向本机、内网或云元数据地址');
    }
    if (this.origins && !this.origins.has(url.origin)) {
      throw new ServiceError(403, 'MODEL_ORIGIN_NOT_ALLOWED', '该模型服务地址尚未获得平台管理员授权');
    }
  }
  fetch(fetchImpl: typeof fetch): typeof fetch {
    return async (input, init) => {
      this.assertUrl(input instanceof Request ? input.url : String(input));
      return fetchImpl(input, { ...init, redirect: 'error' });
    };
  }
}
