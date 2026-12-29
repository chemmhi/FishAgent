import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DERP_VERIFIER_INSTANCE_ID = '__derp_verifier__';
export const ACTIVE_VERIFIER_SOCKET_NAME = 'active-verifier.sock';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeAccountDirName(accountId) {
  const hash = createHash('sha256').update(accountId).digest('hex').slice(0, 12);
  const slug = accountId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'acct';
  return `${slug}-${hash}`;
}

function safeTailscaleHostname(accountId) {
  const hash = createHash('sha256').update(accountId).digest('hex').slice(0, 8);
  const slug = accountId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 18) || 'acct';
  return `fishagent-${slug}-${hash}`.replace(/-+/g, '-').replace(/-$/, '').slice(0, 63);
}

function pickIpv4(ips) {
  if (!Array.isArray(ips)) return undefined;
  return ips.find((item) => typeof item === 'string' && !item.includes(':')) ?? ips.find((item) => typeof item === 'string');
}

function stripCidr(value) {
  if (typeof value !== 'string') return undefined;
  return value.split('/')[0]?.trim() || undefined;
}

async function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function parseTailscaleStatusJson(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const backendState = typeof data?.BackendState === 'string' ? data.BackendState : 'Unknown';
  const authUrl = typeof data?.AuthURL === 'string' && data.AuthURL.trim() ? data.AuthURL.trim() : undefined;
  const selfIps = Array.isArray(data?.Self?.TailscaleIPs) ? data.Self.TailscaleIPs : [];
  const selfIp = pickIpv4(selfIps);
  const selfHostName = typeof data?.Self?.HostName === 'string' ? data.Self.HostName : undefined;
  const selfRelay = typeof data?.Self?.Relay === 'string' && data.Self.Relay.trim() ? data.Self.Relay.trim() : undefined;
  const health = Array.isArray(data?.Health) ? data.Health.filter((item) => typeof item === 'string' && item.trim()) : [];
  const exitStatusIps = Array.isArray(data?.ExitNodeStatus?.TailscaleIPs) ? data.ExitNodeStatus.TailscaleIPs.map(stripCidr).filter(Boolean) : [];
  const activeExitNodeIp = pickIpv4(exitStatusIps);
  const activeExitNodeOnline = typeof data?.ExitNodeStatus?.Online === 'boolean' ? data.ExitNodeStatus.Online : undefined;

  const peers = data?.Peer && typeof data.Peer === 'object' ? Object.values(data.Peer) : [];
  const exitNodes = [];
  for (const peer of peers) {
    if (!peer || typeof peer !== 'object' || !peer.ExitNodeOption) continue;
    const ips = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs.filter((v) => typeof v === 'string') : [];
    const ip = pickIpv4(ips);
    if (!ip) continue;
    exitNodes.push({
      id: typeof peer.ID === 'string' ? peer.ID : ip,
      hostName: typeof peer.HostName === 'string' && peer.HostName ? peer.HostName : ip,
      dnsName: typeof peer.DNSName === 'string' ? peer.DNSName.replace(/\.$/, '') : undefined,
      ip,
      ips,
      online: Boolean(peer.Online),
      os: typeof peer.OS === 'string' && peer.OS ? peer.OS : 'unknown',
      active: Boolean(peer.ExitNode) || (activeExitNodeIp !== undefined && ips.includes(activeExitNodeIp)),
      relay: typeof peer.Relay === 'string' && peer.Relay.trim() ? peer.Relay.trim() : undefined,
      curAddr: typeof peer.CurAddr === 'string' && peer.CurAddr.trim() ? peer.CurAddr.trim() : undefined,
    });
  }

  exitNodes.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });

  const activeNode = exitNodes.find((node) => node.active) ?? (activeExitNodeIp ? exitNodes.find((node) => node.ip === activeExitNodeIp) : undefined);

  return {
    backendState,
    authUrl,
    selfIp,
    selfHostName,
    selfRelay,
    health,
    activeExitNodeIp: activeNode?.ip ?? activeExitNodeIp,
    activeExitNodeName: activeNode?.hostName,
    activeExitNodeOnline,
    exitNodes,
  };
}

export class TailscaleInstanceManager {
  constructor(options = {}) {
    this.stateRoot = options.stateRoot ?? process.env.TAILSCALE_STATE_ROOT ?? '/var/lib/tailscale-gateway';
    this.tailscaleBin = options.tailscaleBin ?? process.env.TAILSCALE_BIN ?? 'tailscale';
    this.tailscaledBin = options.tailscaledBin ?? process.env.TAILSCALED_BIN ?? 'tailscaled';
    this.defaultAuthKey = (options.defaultAuthKey ?? process.env.TAILSCALE_AUTHKEY ?? '').trim() || undefined;
    const rawEnvConfirmTimeout = typeof process.env.TAILSCALE_EXIT_NODE_CONFIRM_TIMEOUT_MS === 'string'
      ? process.env.TAILSCALE_EXIT_NODE_CONFIRM_TIMEOUT_MS.trim()
      : '';
    const envConfirmTimeoutMs = rawEnvConfirmTimeout ? Number(rawEnvConfirmTimeout) : Number.NaN;
    this.exitNodeConfirmTimeoutMs = Number.isFinite(options.exitNodeConfirmTimeoutMs) && options.exitNodeConfirmTimeoutMs >= 0
      ? options.exitNodeConfirmTimeoutMs
      : (Number.isFinite(envConfirmTimeoutMs) && envConfirmTimeoutMs >= 0 ? envConfirmTimeoutMs : 12_000);
    const rawEnvConfirmPoll = typeof process.env.TAILSCALE_EXIT_NODE_CONFIRM_POLL_MS === 'string'
      ? process.env.TAILSCALE_EXIT_NODE_CONFIRM_POLL_MS.trim()
      : '';
    const envConfirmPollMs = rawEnvConfirmPoll ? Number(rawEnvConfirmPoll) : Number.NaN;
    this.exitNodeConfirmPollMs = Number.isFinite(options.exitNodeConfirmPollMs) && options.exitNodeConfirmPollMs > 0
      ? options.exitNodeConfirmPollMs
      : (Number.isFinite(envConfirmPollMs) && envConfirmPollMs > 0 ? envConfirmPollMs : 300);
    this.logger = options.logger ?? console;
    this.instances = new Map();
    this.locks = new Map();
    this.manifestPath = path.join(this.stateRoot, 'manifest.json');
    this.accountsRoot = path.join(this.stateRoot, 'accounts');
    this.socketsRoot = path.join(this.stateRoot, 'sockets');

    mkdirSync(this.accountsRoot, { recursive: true });
    mkdirSync(this.socketsRoot, { recursive: true });
    this.manifest = this.loadManifest();
  }

  hasDefaultAuthKey() {
    return Boolean(this.defaultAuthKey);
  }

  loadManifest() {
    try {
      const text = readFileSync(this.manifestPath, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && parsed.accounts && typeof parsed.accounts === 'object') {
        return parsed;
      }
    } catch {
      // Fresh state volume.
    }
    return { version: 1, accounts: {} };
  }

  saveManifest() {
    const tmpPath = `${this.manifestPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(this.manifest, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, this.manifestPath);
  }

  withAccountLock(accountId, task) {
    const previous = this.locks.get(accountId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.catch(() => undefined).finally(() => {
      if (this.locks.get(accountId) === tail) this.locks.delete(accountId);
    });
    this.locks.set(accountId, tail);
    return next;
  }

  activeVerifierSocketPath() {
    return path.join(this.socketsRoot, ACTIVE_VERIFIER_SOCKET_NAME);
  }

  selectActiveVerifierTarget(preferredEntry) {
    const isAlive = (entry) => Boolean(entry?.child && entry.child.exitCode === null && !entry.child.killed && entry.socketPath && existsSync(entry.socketPath));
    if (preferredEntry && isAlive(preferredEntry) && preferredEntry.backendState === 'Running') {
      return preferredEntry;
    }
    const candidates = [];
    const dedicated = this.instances.get(DERP_VERIFIER_INSTANCE_ID);
    if (dedicated) candidates.push(dedicated);
    for (const [id, entry] of this.instances.entries()) {
      if (id !== DERP_VERIFIER_INSTANCE_ID) candidates.push(entry);
    }
    const runningTarget = candidates.find((entry) => isAlive(entry) && entry.backendState === 'Running');
    if (runningTarget) return runningTarget;
    if (preferredEntry && isAlive(preferredEntry)) return preferredEntry;
    return candidates.find((entry) => isAlive(entry));
  }

  isActiveVerifierReady() {
    const target = this.selectActiveVerifierTarget();
    return Boolean(target && target.backendState === 'Running');
  }

  refreshActiveVerifierSymlink(preferredEntry) {
    if (!this.socketsRoot) return;
    const linkPath = this.activeVerifierSocketPath();
    const target = this.selectActiveVerifierTarget(preferredEntry);
    if (!target) {
      try { unlinkSync(linkPath); } catch { /* ignore */ }
      return;
    }
    const tmpLink = `${linkPath}.${process.pid}.tmp`;
    try { unlinkSync(tmpLink); } catch { /* ignore */ }
    try {
      symlinkSync(path.basename(target.socketPath), tmpLink);
      renameSync(tmpLink, linkPath);
    } catch {
      try { unlinkSync(tmpLink); } catch { /* ignore */ }
    }
  }

  pathsForAccount(accountId) {
    if (accountId === DERP_VERIFIER_INSTANCE_ID) {
      const dirName = 'derp-verifier';
      const accountDir = path.join(this.accountsRoot, dirName);
      const stateFile = path.join(accountDir, 'tailscaled.state');
      const socketPath = path.join(this.socketsRoot, 'derp-verifier.sock');
      return { dirName, accountDir, stateFile, socketPath, hostname: 'fishagent-derp-verifier' };
    }
    const dirName = safeAccountDirName(accountId);
    const accountDir = path.join(this.accountsRoot, dirName);
    const stateFile = path.join(accountDir, 'tailscaled.state');
    const socketPath = path.join(this.socketsRoot, `${dirName}.sock`);
    return { dirName, accountDir, stateFile, socketPath, hostname: safeTailscaleHostname(accountId) };
  }

  async runTailscaleCli(socketPath, args, timeoutMs = 20_000) {
    try {
      const { stdout, stderr } = await execFileAsync(this.tailscaleBin, [`--socket=${socketPath}`, ...args], {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
    } catch {
      // execFile errors include the full command (and potentially the Auth Key).
      throw new Error('Tailscale command failed or timed out');
    }
  }

  async waitForDaemonSocket(socketPath, child, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`tailscaled exited prematurely with code ${child.exitCode}`);
      }
      try {
        await this.runTailscaleCli(socketPath, ['status', '--json'], 2_000);
        return;
      } catch {
        await sleep(200);
      }
    }
    throw new Error('tailscaled socket did not become ready within timeout');
  }

  async ensureDaemonRunning(accountId) {
    const existing = this.instances.get(accountId);
    if (existing && existing.child && existing.child.exitCode === null && !existing.child.killed) {
      return existing;
    }

    const { accountDir, stateFile, socketPath, hostname } = this.pathsForAccount(accountId);
    mkdirSync(accountDir, { recursive: true });
    try { unlinkSync(socketPath); } catch { /* ignore stale socket */ }

    const socksPort = await allocateLoopbackPort();
    const child = spawn(this.tailscaledBin, [
      '--tun=userspace-networking',
      `--state=${stateFile}`,
      `--socket=${socketPath}`,
      `--socks5-server=127.0.0.1:${socksPort}`,
      '--no-logs-no-support',
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const recentStderr = [];
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (!text) return;
      recentStderr.push(text);
      if (recentStderr.length > 20) recentStderr.shift();
    });

    const saved = this.manifest.accounts[accountId];
    const entry = {
      accountId,
      hostname,
      accountDir,
      stateFile,
      socketPath,
      socksPort,
      child,
      loginChild: null,
      // Persisted intent is not proof that this daemon uses the desired exit.
      exitNodeIp: undefined,
      exitNodeName: saved?.exitNodeName ?? undefined,
      recentStderr,
    };

    child.once('exit', (code, signal) => {
      this.logger.warn?.(`[tailscale-gateway] tailscaled exited for account=${accountId} code=${code} signal=${signal}`);
      if (this.instances.get(accountId) === entry) {
        this.instances.delete(accountId);
        this.refreshActiveVerifierSymlink();
      }
    });
    child.once('error', () => {
      entry.exitNodeIp = undefined;
      this.instances.delete(accountId);
      this.refreshActiveVerifierSymlink();
    });

    this.instances.set(accountId, entry);
    await this.waitForDaemonSocket(socketPath, child);
    this.refreshActiveVerifierSymlink();
    return entry;
  }

  async readRawStatus(entry) {
    const { stdout } = await this.runTailscaleCli(entry.socketPath, ['status', '--json'], 8_000);
    const parsed = parseTailscaleStatusJson(stdout);
    entry.backendState = parsed.backendState;
    return parsed;
  }

  isExitNodeConfirmed(status, requestedExitNodeIp) {
    return Boolean(
      status
      && status.backendState === 'Running'
      && status.activeExitNodeIp === requestedExitNodeIp
      && status.activeExitNodeOnline !== false,
    );
  }

  async waitForExitNodeConfirmed(entry, requestedExitNodeIp) {
    const timeoutMs = Number.isFinite(this.exitNodeConfirmTimeoutMs) && this.exitNodeConfirmTimeoutMs >= 0
      ? this.exitNodeConfirmTimeoutMs
      : 12_000;
    const pollMs = Number.isFinite(this.exitNodeConfirmPollMs) && this.exitNodeConfirmPollMs > 0
      ? this.exitNodeConfirmPollMs
      : 300;
    const deadline = Date.now() + timeoutMs;
    let status = await this.readRawStatus(entry);
    while (!this.isExitNodeConfirmed(status, requestedExitNodeIp)) {
      if (status.backendState === 'NeedsLogin' || status.backendState === 'Stopped') {
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollMs, remaining));
      status = await this.readRawStatus(entry);
    }
    return status;
  }

  reconcileConfirmedExitNode(entry, status) {
    if (entry.exitNodeIp && (status.backendState !== 'Running' || status.activeExitNodeIp !== entry.exitNodeIp)) {
      entry.exitNodeIp = undefined;
    }
    const saved = this.manifest?.accounts?.[entry.accountId];
    if (!saved?.enabled || !saved.exitNodeIp) return;
    if (this.isExitNodeConfirmed(status, saved.exitNodeIp)) {
      entry.exitNodeIp = saved.exitNodeIp;
      entry.exitNodeName = status.activeExitNodeName
        ?? status.exitNodes?.find((n) => n.ip === saved.exitNodeIp)?.hostName
        ?? saved.exitNodeName
        ?? entry.exitNodeName;
    }
  }

  async getStatus(accountId) {
    return this.withAccountLock(accountId, async () => {
      const saved = this.manifest.accounts[accountId];
      const existing = this.instances.get(accountId);
      if (!existing || !existing.child || existing.child.exitCode !== null) {
        if (!saved) {
          return {
            accountId,
            running: false,
            backendState: 'NotStarted',
            hasServerAuthKey: this.hasDefaultAuthKey(),
            exitNodes: [],
          };
        }
        // Saved account exists in manifest; lazily ensure daemon is up so status & exit nodes are live.
        const restored = await this.ensureDaemonRunning(accountId);
        const status = await this.readRawStatus(restored);
        this.reconcileConfirmedExitNode(restored, status);
        if (status.backendState === 'Running') {
          this.refreshActiveVerifierSymlink(restored);
        }
        return this.formatPublicStatus(restored, status);
      }
      const status = await this.readRawStatus(existing);
      this.reconcileConfirmedExitNode(existing, status);
      if (status.backendState === 'Running') {
        this.refreshActiveVerifierSymlink(existing);
      }
      return this.formatPublicStatus(existing, status);
    });
  }

  formatPublicStatus(entry, status) {
    return {
      accountId: entry.accountId,
      running: status.backendState === 'Running',
      backendState: status.backendState,
      authUrl: status.backendState === 'Running' ? undefined : status.authUrl,
      selfIp: status.selfIp,
      selfHostName: status.selfHostName ?? entry.hostname,
      selfRelay: status.selfRelay,
      selectedExitNodeIp: status.activeExitNodeIp ?? entry.exitNodeIp,
      selectedExitNodeName: status.activeExitNodeName ?? entry.exitNodeName,
      activeExitNodeOnline: status.activeExitNodeOnline,
      hasServerAuthKey: this.hasDefaultAuthKey(),
      exitNodes: status.exitNodes,
    };
  }

  async ensureConnected(accountId, options = {}) {
    return this.withAccountLock(accountId, async () => {
      const entry = await this.ensureDaemonRunning(accountId);
      let status = await this.readRawStatus(entry);
      const authKey = typeof options.authKey === 'string' && options.authKey.trim()
        ? options.authKey.trim()
        : this.defaultAuthKey;
      const requestedExitNodeIp = typeof options.exitNodeIp === 'string' && options.exitNodeIp.trim()
        ? options.exitNodeIp.trim()
        : undefined;
      const requestedExitNodeName = typeof options.exitNodeName === 'string' && options.exitNodeName.trim()
        ? options.exitNodeName.trim()
        : undefined;

      if (status.backendState !== 'Running') {
        if (authKey) {
          const upArgs = [
            'up',
            `--hostname=${entry.hostname}`,
            `--authkey=${authKey}`,
            '--accept-dns=true',
            '--accept-routes=false',
            '--timeout=20s',
          ];
          if (requestedExitNodeIp) {
            upArgs.push(`--exit-node=${requestedExitNodeIp}`, '--exit-node-allow-lan-access=false');
          }
          await this.runTailscaleCli(entry.socketPath, upArgs, 25_000);
          status = await this.readRawStatus(entry);
        } else {
          // Non-blocking interactive login: spawn `tailscale up` once and poll until AuthURL is available.
          if (!entry.loginChild || entry.loginChild.exitCode !== null) {
            const upArgs = [
              `--socket=${entry.socketPath}`,
              'up',
              `--hostname=${entry.hostname}`,
              '--accept-dns=true',
              '--accept-routes=false',
            ];
            entry.loginChild = spawn(this.tailscaleBin, upArgs, { stdio: ['ignore', 'ignore', 'ignore'] });
            entry.loginChild.once('error', () => { entry.loginChild = null; });
            entry.loginChild.once('exit', () => { entry.loginChild = null; });
          }

          const deadline = Date.now() + 8_000;
          while (Date.now() < deadline) {
            status = await this.readRawStatus(entry);
            if (status.backendState === 'Running' || status.authUrl) break;
            await sleep(250);
          }
        }
      }

      if (status.backendState === 'Running' && requestedExitNodeIp) {
        // Block new tunnels until the daemon confirms the selected exit.
        entry.exitNodeIp = undefined;
        await this.runTailscaleCli(entry.socketPath, [
          'set',
          `--exit-node=${requestedExitNodeIp}`,
          '--exit-node-allow-lan-access=false',
        ], 15_000);
        status = await this.waitForExitNodeConfirmed(entry, requestedExitNodeIp);
        if (!this.isExitNodeConfirmed(status, requestedExitNodeIp)) {
          const targetPeer = status.exitNodes?.find((n) => n.ip === requestedExitNodeIp);
          this.logger?.warn?.(
            `[tailscale-gateway] exit node not confirmed online account=${accountId} requested=${requestedExitNodeIp} `
            + `backendState=${status.backendState} activeExit=${status.activeExitNodeIp ?? 'none'} `
            + `activeOnline=${String(status.activeExitNodeOnline)} selfRelay=${status.selfRelay ?? 'none'} `
            + `peerOnline=${String(targetPeer?.online)} peerRelay=${targetPeer?.relay ?? 'none'} `
            + `peerCurAddr=${targetPeer?.curAddr ?? 'none'}`,
          );
          throw new Error('Tailscale exit node selection was not confirmed online');
        }
        entry.exitNodeIp = requestedExitNodeIp;
        entry.exitNodeName = requestedExitNodeName ?? status.exitNodes.find((n) => n.ip === requestedExitNodeIp)?.hostName ?? entry.exitNodeName;
      } else if (status.backendState === 'Running' && options.clearExitNode) {
        entry.exitNodeIp = undefined;
        await this.runTailscaleCli(entry.socketPath, ['set', '--exit-node='], 15_000);
        entry.exitNodeIp = undefined;
        entry.exitNodeName = undefined;
        status = await this.readRawStatus(entry);
      }

      if (status.backendState === 'Running') {
        this.refreshActiveVerifierSymlink(entry);
      }

      if (options.persist !== false) {
        this.manifest.accounts[accountId] = {
          accountId,
          exitNodeIp: entry.exitNodeIp ?? status.activeExitNodeIp ?? this.manifest.accounts[accountId]?.exitNodeIp,
          exitNodeName: entry.exitNodeName ?? status.activeExitNodeName ?? this.manifest.accounts[accountId]?.exitNodeName,
          enabled: Boolean(entry.exitNodeIp ?? status.activeExitNodeIp),
          updatedAt: new Date().toISOString(),
        };
        this.saveManifest();
      }

      return this.formatPublicStatus(entry, status);
    });
  }

  async stopInstanceUnlocked(accountId, options = {}) {
    const entry = this.instances.get(accountId);
    if (entry) {
      if (entry.loginChild && entry.loginChild.exitCode === null) {
        try { entry.loginChild.kill('SIGTERM'); } catch { /* ignore */ }
      }
      if (entry.child && entry.child.exitCode === null) {
        entry.child.kill('SIGTERM');
        const deadline = Date.now() + 3_000;
        while (entry.child.exitCode === null && Date.now() < deadline) {
          await sleep(100);
        }
        if (entry.child.exitCode === null) {
          try { entry.child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      try { unlinkSync(entry.socketPath); } catch { /* ignore */ }
      this.instances.delete(accountId);
      this.refreshActiveVerifierSymlink();
    }

    if (options.purgeState) {
      const { accountDir, socketPath } = this.pathsForAccount(accountId);
      try { unlinkSync(socketPath); } catch { /* ignore */ }
      try { rmSync(accountDir, { recursive: true, force: true }); } catch { /* ignore */ }
      if (accountId !== DERP_VERIFIER_INSTANCE_ID) {
        delete this.manifest.accounts[accountId];
      }
    } else if (accountId !== DERP_VERIFIER_INSTANCE_ID && this.manifest.accounts[accountId]) {
      this.manifest.accounts[accountId] = {
        ...this.manifest.accounts[accountId],
        enabled: false,
        exitNodeIp: undefined,
        exitNodeName: undefined,
        updatedAt: new Date().toISOString(),
      };
    }

    return { accountId, stopped: true, purged: Boolean(options.purgeState) };
  }

  async stopInstance(accountId, options = {}) {
    return this.withAccountLock(accountId, async () => {
      const result = await this.stopInstanceUnlocked(accountId, options);
      this.saveManifest();
      return result;
    });
  }

  formatDerpVerifierStatus(entry, status, shared = false) {
    const socketPath = this.activeVerifierSocketPath();
    return {
      running: status.backendState === 'Running',
      backendState: status.backendState,
      authUrl: status.backendState === 'Running' ? undefined : status.authUrl,
      selfIp: status.selfIp,
      selfHostName: status.selfHostName ?? entry?.hostname ?? 'fishagent-derp-verifier',
      selfRelay: status.selfRelay,
      socketPath,
      sharedFromAccount: shared,
      hasServerAuthKey: this.hasDefaultAuthKey(),
    };
  }

  async getDerpVerifierStatus() {
    return this.withAccountLock(DERP_VERIFIER_INSTANCE_ID, async () => {
      const saved = this.manifest.derpVerifier;
      const existing = this.instances.get(DERP_VERIFIER_INSTANCE_ID);
      if (existing && existing.child && existing.child.exitCode === null) {
        const status = await this.readRawStatus(existing);
        existing.backendState = status.backendState;
        if (status.backendState === 'Running') {
          this.refreshActiveVerifierSymlink(existing);
          return this.formatDerpVerifierStatus(existing, status, false);
        }
      } else if (saved?.enabled) {
        const restored = await this.ensureDaemonRunning(DERP_VERIFIER_INSTANCE_ID);
        const status = await this.readRawStatus(restored);
        restored.backendState = status.backendState;
        if (status.backendState === 'Running') {
          this.refreshActiveVerifierSymlink(restored);
          return this.formatDerpVerifierStatus(restored, status, false);
        }
      }

      // Reuse any live account Tailnet instance automatically so users never need a second authorization.
      for (const [id, entry] of this.instances.entries()) {
        if (id === DERP_VERIFIER_INSTANCE_ID || !entry?.child || entry.child.exitCode !== null || entry.child.killed) continue;
        try {
          const status = await this.readRawStatus(entry);
          entry.backendState = status.backendState;
          if (status.backendState === 'Running') {
            this.refreshActiveVerifierSymlink(entry);
            return this.formatDerpVerifierStatus(entry, status, true);
          }
        } catch {
          // Try next live instance.
        }
      }

      if (existing && existing.child && existing.child.exitCode === null) {
        const status = await this.readRawStatus(existing);
        return this.formatDerpVerifierStatus(existing, status, false);
      }
      return this.formatDerpVerifierStatus(undefined, { backendState: 'NotStarted' }, false);
    });
  }

  async ensureDerpVerifier(options = {}) {
    return this.withAccountLock(DERP_VERIFIER_INSTANCE_ID, async () => {
      const entry = await this.ensureDaemonRunning(DERP_VERIFIER_INSTANCE_ID);
      let status = await this.readRawStatus(entry);
      const authKey = typeof options.authKey === 'string' && options.authKey.trim()
        ? options.authKey.trim()
        : this.defaultAuthKey;

      if (status.backendState !== 'Running') {
        if (authKey) {
          const upArgs = [
            'up',
            `--hostname=${entry.hostname}`,
            `--authkey=${authKey}`,
            '--accept-dns=false',
            '--accept-routes=false',
            '--timeout=20s',
          ];
          await this.runTailscaleCli(entry.socketPath, upArgs, 25_000);
          status = await this.readRawStatus(entry);
        } else {
          if (!entry.loginChild || entry.loginChild.exitCode !== null) {
            const upArgs = [
              `--socket=${entry.socketPath}`,
              'up',
              `--hostname=${entry.hostname}`,
              '--accept-dns=false',
              '--accept-routes=false',
            ];
            entry.loginChild = spawn(this.tailscaleBin, upArgs, { stdio: ['ignore', 'ignore', 'ignore'] });
            entry.loginChild.once('error', () => { entry.loginChild = null; });
            entry.loginChild.once('exit', () => { entry.loginChild = null; });
          }

          const deadline = Date.now() + 8_000;
          while (Date.now() < deadline) {
            status = await this.readRawStatus(entry);
            if (status.backendState === 'Running' || status.authUrl) break;
            await sleep(250);
          }
        }
      }

      if (status.backendState === 'Running') {
        this.refreshActiveVerifierSymlink(entry);
      }

      if (options.persist !== false) {
        this.manifest.derpVerifier = {
          enabled: true,
          updatedAt: new Date().toISOString(),
        };
        this.saveManifest();
      }

      return this.formatDerpVerifierStatus(entry, status);
    });
  }

  async stopDerpVerifier(options = {}) {
    return this.withAccountLock(DERP_VERIFIER_INSTANCE_ID, async () => {
      const result = await this.stopInstanceUnlocked(DERP_VERIFIER_INSTANCE_ID, options);
      if (options.purgeState) {
        delete this.manifest.derpVerifier;
      } else if (this.manifest.derpVerifier) {
        this.manifest.derpVerifier = {
          ...this.manifest.derpVerifier,
          enabled: false,
          updatedAt: new Date().toISOString(),
        };
      }
      this.saveManifest();
      return { stopped: result.stopped, purged: result.purged };
    });
  }

  /**
   * Fail-closed upstream lookup used by socks5-mux.mjs.
   * Only returns the account's dedicated loopback tailscaled port if the daemon
   * is alive AND explicitly bound to an exit node IP.
   */
  resolveSocksUpstream(accountId, expectedExitNodeIp) {
    if (accountId === DERP_VERIFIER_INSTANCE_ID) return null;
    const entry = this.instances.get(accountId);
    if (!entry || !entry.child || entry.child.exitCode !== null || entry.child.killed) return null;
    if (!entry.exitNodeIp) return null;
    if (expectedExitNodeIp && entry.exitNodeIp !== expectedExitNodeIp) return null;
    return { host: '127.0.0.1', port: entry.socksPort };
  }

  async restoreAll() {
    if (this.manifest.derpVerifier?.enabled) {
      try {
        await this.ensureDerpVerifier({ persist: true });
        this.logger.log?.('[tailscale-gateway] restored derp-verifier');
      } catch (error) {
        this.logger.warn?.('[tailscale-gateway] restore failed for derp-verifier:', error instanceof Error ? error.message : String(error));
      }
    }
    const entries = Object.values(this.manifest.accounts).filter((item) => item?.enabled && item?.exitNodeIp);
    for (const item of entries) {
      try {
        await this.ensureConnected(item.accountId, {
          exitNodeIp: item.exitNodeIp,
          exitNodeName: item.exitNodeName,
          persist: true,
        });
        this.logger.log?.(`[tailscale-gateway] restored account=${item.accountId} exitNode=${item.exitNodeIp}`);
      } catch (error) {
        this.logger.warn?.(`[tailscale-gateway] restore failed for account=${item.accountId}:`, error instanceof Error ? error.message : String(error));
      }
    }
  }

  async shutdown() {
    const ids = [...this.instances.keys()];
    await Promise.allSettled(ids.map(async (accountId) => {
      const entry = this.instances.get(accountId);
      if (!entry) return;
      if (entry.loginChild && entry.loginChild.exitCode === null) {
        try { entry.loginChild.kill('SIGTERM'); } catch { /* ignore */ }
      }
      if (entry.child && entry.child.exitCode === null) {
        entry.child.kill('SIGTERM');
      }
    }));
    this.instances.clear();
    this.refreshActiveVerifierSymlink();
  }
}
