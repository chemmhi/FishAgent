import { X509Certificate, createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { crc32 } from 'node:zlib';

const DEFAULT_PUBLIC_IP_URLS = [
  'https://api.ipify.org',
  'https://myip.ipip.net/s',
  'https://ifconfig.me/ip',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePort(raw, fallback) {
  const num = Number(String(raw ?? '').trim());
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : fallback;
}

export class DerpServerValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'DerpServerValidationError';
    this.statusCode = statusCode;
  }
}

export function isPublicIpv4(raw) {
  if (typeof raw !== 'string') return false;
  const ip = raw.trim();
  if (!isIPv4(ip)) return false;
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map((segment) => {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(segment)) return -1;
    return Number(segment);
  });
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

export function computeCertFingerprintFromRaw(rawDer) {
  const digest = createHash('sha256').update(rawDer).digest('hex');
  return `sha256-raw:${digest}`;
}

export function readSelfSignedCertInfo(certPath, nowMs = Date.now()) {
  const pem = readFileSync(certPath, 'utf8');
  const x509 = new X509Certificate(pem);
  const certName = computeCertFingerprintFromRaw(x509.raw);
  const expiresMs = Date.parse(x509.validTo);
  const certExpiresAt = Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : undefined;
  const expired = Number.isFinite(expiresMs) ? nowMs >= expiresMs : false;
  return { certName, certExpiresAt, expired };
}

export async function probeTlsEndpoint({
  host,
  port,
  expectedCertName,
  timeoutMs = 5_000,
}) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve({
        ...result,
        latencyMs: Math.max(1, Date.now() - startedAt),
      });
    };

    const socket = tls.connect({
      host,
      port,
      rejectUnauthorized: false,
    }, () => {
      try {
        const peer = socket.getPeerCertificate(true);
        const raw = peer && Buffer.isBuffer(peer.raw) ? peer.raw : undefined;
        const actualCertName = raw ? computeCertFingerprintFromRaw(raw) : undefined;
        const certMatched = Boolean(expectedCertName && actualCertName && actualCertName === expectedCertName);
        finish({
          reachable: true,
          certMatched,
          actualCertName,
        });
      } catch (error) {
        finish({
          reachable: false,
          certMatched: false,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    });

    const timer = setTimeout(() => {
      finish({
        reachable: false,
        certMatched: false,
        errorMessage: 'TLS connection timed out',
      });
    }, timeoutMs);

    socket.once('error', (error) => {
      finish({
        reachable: false,
        certMatched: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    });
  });
}

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_FINGERPRINT_XOR = 0x5354554e;
const STUN_SOFTWARE_TAILNODE = Buffer.from('tailnode', 'ascii');

export async function probeStunEndpoint({
  host,
  port,
  timeoutMs = 3_000,
}) {
  const startedAt = Date.now();
  const txId = randomBytes(12);
  // Tailscale derper's net/stun.ParseBindingRequest requires both
  // SOFTWARE="tailnode" (0x8022) and FINGERPRINT (0x8028, CRC32 ^ 0x5354554e).
  const request = Buffer.alloc(20 + 4 + STUN_SOFTWARE_TAILNODE.length + 8);
  request.writeUInt16BE(0x0001, 0); // Binding Request
  request.writeUInt16BE(4 + STUN_SOFTWARE_TAILNODE.length + 8, 2); // Message Length incl. FINGERPRINT
  request.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(request, 8);
  request.writeUInt16BE(0x8022, 20); // SOFTWARE
  request.writeUInt16BE(STUN_SOFTWARE_TAILNODE.length, 22);
  STUN_SOFTWARE_TAILNODE.copy(request, 24);
  const fpOffset = 24 + STUN_SOFTWARE_TAILNODE.length;
  const fingerprint = (crc32(request.subarray(0, fpOffset)) ^ STUN_FINGERPRINT_XOR) >>> 0;
  request.writeUInt16BE(0x8028, fpOffset); // FINGERPRINT
  request.writeUInt16BE(4, fpOffset + 2);
  request.writeUInt32BE(fingerprint, fpOffset + 4);

  return new Promise((resolve) => {
    let settled = false;
    const socket = dgram.createSocket('udp4');
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      resolve({
        ...result,
        latencyMs: Math.max(1, Date.now() - startedAt),
      });
    };

    const timer = setTimeout(() => {
      finish({
        reachable: false,
        errorMessage: 'STUN UDP timed out',
      });
    }, timeoutMs);

    socket.on('message', (msg) => {
      if (
        msg.length >= 20
        && msg.readUInt16BE(0) === 0x0101
        && msg.readUInt32BE(4) === STUN_MAGIC_COOKIE
        && msg.subarray(8, 20).equals(txId)
      ) {
        finish({ reachable: true });
      }
    });

    socket.once('error', (error) => {
      finish({
        reachable: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    });

    socket.send(request, port, host, (error) => {
      if (error) {
        finish({
          reachable: false,
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    });
  });
}

export class BuiltInDerpServerManager {
  constructor(options = {}) {
    this.stateRoot = options.stateRoot ?? process.env.TAILSCALE_STATE_ROOT ?? '/var/lib/tailscale-gateway';
    this.derperBin = options.derperBin ?? process.env.TAILSCALE_DERPER_BIN ?? 'derper';
    this.derpPort = parsePort(options.derpPort ?? process.env.TAILSCALE_DERP_PORT, 8443);
    this.stunPort = parsePort(options.stunPort ?? process.env.TAILSCALE_DERP_STUN_PORT, 3478);
    this.verifierSocketPath = options.verifierSocketPath ?? path.join(this.stateRoot, 'sockets', 'active-verifier.sock');
    this.isVerifierReadyFn = options.isVerifierReady ?? (() => existsSync(this.verifierSocketPath));
    this.publicIpUrls = Array.isArray(options.publicIpUrls) && options.publicIpUrls.length > 0
      ? options.publicIpUrls
      : DEFAULT_PUBLIC_IP_URLS;
    this.publicIpCacheTtlMs = Number.isFinite(options.publicIpCacheTtlMs) && options.publicIpCacheTtlMs >= 0
      ? options.publicIpCacheTtlMs
      : 10 * 60_000;
    this.readyTimeoutMs = Number.isFinite(options.readyTimeoutMs) && options.readyTimeoutMs > 0
      ? options.readyTimeoutMs
      : 10_000;
    this.readyPollMs = Number.isFinite(options.readyPollMs) && options.readyPollMs > 0
      ? options.readyPollMs
      : 150;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.probeTlsImpl = options.probeTlsImpl ?? probeTlsEndpoint;
    this.probeStunImpl = options.probeStunImpl ?? probeStunEndpoint;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.nowImpl = options.nowImpl ?? (() => Date.now());
    this.logger = options.logger ?? console;

    this.configPath = path.join(this.stateRoot, 'derp-config.json');
    this.certsDir = path.join(this.stateRoot, 'derp-certs');
    mkdirSync(this.certsDir, { recursive: true });

    this.config = this.loadConfig();
    this.child = null;
    this.activePublicIp = undefined;
    this.certName = undefined;
    this.certExpiresAt = undefined;
    this.lastError = undefined;
    this.recentStderr = [];
    this.lock = Promise.resolve();
    this.cachedPublicIp = undefined;
    this.cachedPublicIpAt = 0;
  }

  withLock(task) {
    const next = this.lock.catch(() => undefined).then(task);
    this.lock = next.catch(() => undefined);
    return next;
  }

  loadConfig() {
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          version: 1,
          enabled: Boolean(parsed.enabled),
          publicIp: typeof parsed.publicIp === 'string' && isPublicIpv4(parsed.publicIp) ? parsed.publicIp.trim() : undefined,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
        };
      }
    } catch {
      // Fresh config.
    }
    return { version: 1, enabled: false };
  }

  saveConfig(next) {
    this.config = {
      version: 1,
      enabled: Boolean(next.enabled),
      ...(next.publicIp ? { publicIp: next.publicIp } : {}),
      updatedAt: new Date(this.nowImpl()).toISOString(),
    };
    const tmpPath = `${this.configPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(this.config, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, this.configPath);
  }

  certPathsForIp(publicIp) {
    return {
      certPath: path.join(this.certsDir, `${publicIp}.crt`),
      keyPath: path.join(this.certsDir, `${publicIp}.key`),
    };
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async detectPublicIp(force = false) {
    const now = this.nowImpl();
    if (!force && this.cachedPublicIp && now - this.cachedPublicIpAt < this.publicIpCacheTtlMs) {
      return this.cachedPublicIp;
    }
    for (const url of this.publicIpUrls) {
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) continue;
        const text = (await res.text()).trim();
        const match = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
        if (match && isPublicIpv4(match[0])) {
          this.cachedPublicIp = match[0];
          this.cachedPublicIpAt = now;
          return this.cachedPublicIp;
        }
      } catch {
        // Try next IP detection endpoint.
      }
    }
    return this.cachedPublicIp;
  }

  async stopChildUnlocked() {
    const child = this.child;
    if (!child) return;
    this.child = null;
    if (child.exitCode === null && !child.killed) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      const deadline = Date.now() + 3_000;
      while (child.exitCode === null && Date.now() < deadline) {
        await sleep(100);
      }
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
  }

  async formatStatus({ detectIp = false } = {}) {
    const running = this.isRunning();
    const publicIp = running ? this.activePublicIp : this.config.publicIp;
    let certName = running ? this.certName : undefined;
    let certExpiresAt = running ? this.certExpiresAt : undefined;
    if (!certName && publicIp) {
      const { certPath } = this.certPathsForIp(publicIp);
      if (existsSync(certPath)) {
        try {
          const info = readSelfSignedCertInfo(certPath, this.nowImpl());
          if (!info.expired) {
            certName = info.certName;
            certExpiresAt = info.certExpiresAt;
          }
        } catch {
          // Ignore unreadable cert until next start rotates it.
        }
      }
    }
    let detectedPublicIp = this.cachedPublicIp;
    if (detectIp && !publicIp && !detectedPublicIp) {
      detectedPublicIp = await this.detectPublicIp(false);
    }
    const verifierReady = Boolean(await this.isVerifierReadyFn());
    return {
      running,
      enabled: Boolean(this.config.enabled),
      publicIp,
      detectedPublicIp,
      derpPort: this.derpPort,
      stunPort: this.stunPort,
      certName,
      certExpiresAt,
      verifierReady,
      lastError: this.lastError,
    };
  }

  async getStatus() {
    return this.withLock(async () => this.formatStatus({ detectIp: true }));
  }

  async start(input = {}) {
    const rawIp = typeof input.publicIp === 'string' ? input.publicIp.trim() : '';
    if (!isPublicIpv4(rawIp)) {
      throw new DerpServerValidationError('请填写有效的公网 IPv4 地址（不支持内网、回环或保留地址）', 400);
    }

    return this.withLock(async () => {
      await this.stopChildUnlocked();
      this.lastError = undefined;
      this.recentStderr = [];

      const { certPath, keyPath } = this.certPathsForIp(rawIp);
      if (existsSync(certPath)) {
        let shouldRotate = false;
        try {
          const info = readSelfSignedCertInfo(certPath, this.nowImpl());
          if (info.expired) shouldRotate = true;
        } catch {
          shouldRotate = true;
        }
        if (shouldRotate) {
          try { unlinkSync(certPath); } catch { /* ignore */ }
          try { unlinkSync(keyPath); } catch { /* ignore */ }
        }
      }

      const args = [
        `-hostname=${rawIp}`,
        `-a=:${this.derpPort}`,
        '-http-port=-1',
        '-stun',
        `-stun-port=${this.stunPort}`,
        '-certmode=manual',
        `-certdir=${this.certsDir}`,
        '-verify-clients',
        `-socket=${this.verifierSocketPath}`,
      ];

      let spawnError;
      const child = this.spawnImpl(this.derperBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child = child;
      this.activePublicIp = rawIp;

      const captureOutput = (chunk) => {
        const text = String(chunk).trim();
        if (!text) return;
        this.recentStderr.push(text);
        if (this.recentStderr.length > 20) this.recentStderr.shift();
      };
      child.stdout?.on('data', captureOutput);
      child.stderr?.on('data', captureOutput);
      child.once('error', (error) => {
        spawnError = error;
        if (this.child === child) {
          this.child = null;
          this.lastError = error instanceof Error ? error.message : String(error);
        }
      });
      child.once('exit', (code, signal) => {
        this.logger.warn?.(`[tailscale-gateway:derper] exited code=${code} signal=${signal}`);
        if (this.child === child) {
          this.child = null;
          if (code !== 0 && code !== null) {
            this.lastError = this.recentStderr.at(-1) ?? `derper exited with code ${code}`;
          }
        }
      });

      const deadline = Date.now() + this.readyTimeoutMs;
      let certInfo;
      let tlsReady = false;
      while (Date.now() < deadline) {
        if (spawnError) {
          this.lastError = spawnError instanceof Error ? spawnError.message : String(spawnError);
          throw new Error(`内置 DERP 启动失败：${this.lastError}`);
        }
        if (child.exitCode !== null) {
          const detail = this.recentStderr.at(-1) ?? `exit code ${child.exitCode}`;
          this.lastError = detail;
          throw new Error(`内置 DERP 进程提前退出：${detail}`);
        }
        if (existsSync(certPath)) {
          try {
            const parsed = readSelfSignedCertInfo(certPath, this.nowImpl());
            if (!parsed.expired) {
              certInfo = parsed;
              try { chmodSync(keyPath, 0o600); } catch { /* ignore on non-POSIX */ }
              const localProbe = await this.probeTlsImpl({
                host: '127.0.0.1',
                port: this.derpPort,
                expectedCertName: parsed.certName,
                timeoutMs: 1_500,
              });
              if (localProbe.reachable && localProbe.certMatched) {
                tlsReady = true;
                break;
              }
            }
          } catch {
            // Cert may still be flushing to disk; retry until deadline.
          }
        }
        await sleep(this.readyPollMs);
      }

      if (!tlsReady || !certInfo) {
        const detail = this.recentStderr.at(-1) ?? '等待内置 DERP 监听与自签证书就绪超时';
        await this.stopChildUnlocked();
        this.lastError = detail;
        throw new Error(`内置 DERP 启动失败：${detail}`);
      }

      this.certName = certInfo.certName;
      this.certExpiresAt = certInfo.certExpiresAt;
      this.lastError = undefined;
      this.saveConfig({ enabled: true, publicIp: rawIp });
      return this.formatStatus({ detectIp: false });
    });
  }

  async stop() {
    return this.withLock(async () => {
      await this.stopChildUnlocked();
      this.lastError = undefined;
      this.saveConfig({ enabled: false, publicIp: this.config.publicIp ?? this.activePublicIp });
      return this.formatStatus({ detectIp: false });
    });
  }

  async probe() {
    return this.withLock(async () => {
      if (!this.isRunning() || !this.activePublicIp || !this.certName) {
        return {
          status: 'unreachable',
          localListening: false,
          publicReachable: false,
          certMatched: false,
          message: '本机中继尚未启动，请先点击「一键启动本机中继」。',
        };
      }

      const localProbe = await this.probeTlsImpl({
        host: '127.0.0.1',
        port: this.derpPort,
        expectedCertName: this.certName,
        timeoutMs: 5_000,
      });
      if (!localProbe.reachable || !localProbe.certMatched) {
        return {
          status: 'unreachable',
          localListening: false,
          publicReachable: false,
          certMatched: false,
          latencyMs: localProbe.latencyMs,
          message: '本机中继端口未响应，请尝试重新启动本机中继。',
        };
      }

      const publicProbe = await this.probeTlsImpl({
        host: this.activePublicIp,
        port: this.derpPort,
        expectedCertName: this.certName,
        timeoutMs: 5_000,
      });

      if (publicProbe.reachable && publicProbe.certMatched) {
        const stunProbe = await this.probeStunImpl({
          host: this.activePublicIp,
          port: this.stunPort,
          timeoutMs: 3_000,
        });
        if (stunProbe.reachable) {
          return {
            status: 'reachable',
            localListening: true,
            publicReachable: true,
            certMatched: true,
            stunReachable: true,
            latencyMs: publicProbe.latencyMs,
            stunLatencyMs: stunProbe.latencyMs,
            message: `公网端口 TCP ${this.derpPort}（${publicProbe.latencyMs} ms）与 UDP ${this.stunPort} STUN（${stunProbe.latencyMs} ms）均已放行，且证书指纹一致。`,
          };
        }
        return {
          status: 'inconclusive',
          localListening: true,
          publicReachable: true,
          certMatched: true,
          stunReachable: false,
          latencyMs: publicProbe.latencyMs,
          stunLatencyMs: stunProbe.latencyMs,
          message: `公网端口 TCP ${this.derpPort} 已放行且证书指纹一致（${publicProbe.latencyMs} ms），但 UDP ${this.stunPort}（STUN）探测超时——4G/5G 中继已可正常使用；如需优化直连打洞，请确认安全组已放行 UDP ${this.stunPort}。`,
        };
      }

      if (publicProbe.reachable && !publicProbe.certMatched) {
        return {
          status: 'unreachable',
          localListening: true,
          publicReachable: true,
          certMatched: false,
          latencyMs: publicProbe.latencyMs,
          message: `公网 ${this.activePublicIp}:${this.derpPort} 返回的证书指纹与本机中继不一致，请确认端口未被其他服务占用且公网 IP 填写正确。`,
        };
      }

      return {
        status: 'inconclusive',
        localListening: true,
        publicReachable: false,
        certMatched: true,
        latencyMs: publicProbe.latencyMs,
        message: `本机中继已正常监听，但服务器自身回环探测公网 IP 超时（可能是安全组未放行 TCP ${this.derpPort}，或云厂商 VPC 限制本机回环访问公网 IP）。请确认安全组已放行 TCP ${this.derpPort} / UDP ${this.stunPort}，或用手机 4G/5G 浏览器访问 https://${this.activePublicIp}:${this.derpPort} 复核。`,
      };
    });
  }

  async restore() {
    if (!this.config.enabled || !this.config.publicIp) return;
    try {
      await this.start({ publicIp: this.config.publicIp });
      this.logger.log?.(`[tailscale-gateway:derper] restored built-in DERP ip=${this.config.publicIp} port=${this.derpPort}`);
    } catch (error) {
      this.logger.warn?.('[tailscale-gateway:derper] restore failed:', error instanceof Error ? error.message : String(error));
    }
  }

  async shutdown() {
    await this.withLock(async () => {
      await this.stopChildUnlocked();
    });
  }
}
