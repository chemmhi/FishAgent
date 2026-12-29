import assert from 'node:assert/strict';
import test from 'node:test';
import { DERP_VERIFIER_INSTANCE_ID, parseTailscaleStatusJson, TailscaleInstanceManager } from './manager.mjs';

function managerHarness() {
  const manager = Object.create(TailscaleInstanceManager.prototype);
  const entry = { accountId: 'a', socketPath: 'test', socksPort: 1234, child: { exitCode: null, killed: false }, exitNodeIp: '100.64.0.1' };
  manager.locks = new Map();
  manager.instances = new Map([['a', entry]]);
  manager.manifest = { accounts: {} };
  manager.exitNodeConfirmTimeoutMs = 60;
  manager.exitNodeConfirmPollMs = 10;
  manager.logger = { warn: () => {}, log: () => {} };
  manager.ensureDaemonRunning = async () => entry;
  manager.hasDefaultAuthKey = () => false;
  manager.saveManifest = () => {};
  manager.readRawStatus = async () => ({ backendState: 'Running', activeExitNodeIp: '100.64.0.1', exitNodes: [] });
  return { manager, entry };
}

test('failed account task rejects to caller without poisoning the lock queue', async () => {
  const { manager } = managerHarness();
  await assert.rejects(manager.withAccountLock('a', async () => { throw new Error('failed'); }), /failed/);
  assert.equal(await manager.withAccountLock('a', async () => 42), 42);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.locks.size, 0);
});

test('failed or unconfirmed exit switch blocks SOCKS routing', async () => {
  const { manager } = managerHarness();
  manager.runTailscaleCli = async () => { throw new Error('set failed'); };
  await assert.rejects(manager.ensureConnected('a', { exitNodeIp: '100.64.0.2' }), /set failed/);
  assert.equal(manager.resolveSocksUpstream('a'), null);
  manager.runTailscaleCli = async () => ({ stdout: '', stderr: '' });
  await assert.rejects(manager.ensureConnected('a', { exitNodeIp: '100.64.0.2' }), /exit node/i);
  assert.equal(manager.resolveSocksUpstream('a'), null);
});

test('confirmed exit selection enables account routing and clearing disables it', async () => {
  const { manager } = managerHarness();
  manager.runTailscaleCli = async () => ({ stdout: '', stderr: '' });
  manager.readRawStatus = async () => ({ backendState: 'Running', activeExitNodeIp: '100.64.0.2', activeExitNodeOnline: true, exitNodes: [] });
  await manager.ensureConnected('a', { exitNodeIp: '100.64.0.2' });
  assert.deepEqual(manager.resolveSocksUpstream('a'), { host: '127.0.0.1', port: 1234 });
  assert.equal(manager.resolveSocksUpstream('a', '100.64.0.1'), null);
  assert.deepEqual(manager.resolveSocksUpstream('a', '100.64.0.2'), { host: '127.0.0.1', port: 1234 });
  await manager.ensureConnected('a', { clearExitNode: true });
  assert.equal(manager.resolveSocksUpstream('a'), null);
});

test('CLI failure never exposes Auth Key in command diagnostics', async () => {
  const manager = Object.create(TailscaleInstanceManager.prototype);
  manager.tailscaleBin = process.execPath;
  await assert.rejects(manager.runTailscaleCli('test', ['up', '--authkey=secret-test-key']), (error) => {
    assert.equal(error.message.includes('secret-test-key'), false);
    assert.equal(JSON.stringify(error).includes('secret-test-key'), false);
    return true;
  });
});

test('exit node confirmation polls through brief WiFi-to-mobile handoff before succeeding', async () => {
  const { manager } = managerHarness();
  manager.exitNodeConfirmTimeoutMs = 500;
  manager.exitNodeConfirmPollMs = 10;
  manager.runTailscaleCli = async () => ({ stdout: '', stderr: '' });
  let reads = 0;
  manager.readRawStatus = async () => {
    reads += 1;
    // Call 1: initial status before `set`; Calls 2-3: transient offline during handoff; Call 4: confirmed online.
    if (reads <= 1) {
      return { backendState: 'Running', activeExitNodeIp: '100.64.0.1', activeExitNodeOnline: true, exitNodes: [] };
    }
    if (reads <= 3) {
      return { backendState: 'Running', activeExitNodeIp: '100.115.48.3', activeExitNodeOnline: false, selfRelay: 'sfo', exitNodes: [{ ip: '100.115.48.3', hostName: 'ace-3', online: true, relay: 'lax' }] };
    }
    return { backendState: 'Running', activeExitNodeIp: '100.115.48.3', activeExitNodeOnline: true, selfRelay: 'sfo', exitNodes: [{ ip: '100.115.48.3', hostName: 'ace-3', online: true, relay: 'lax' }] };
  };

  const result = await manager.ensureConnected('a', { exitNodeIp: '100.115.48.3', exitNodeName: 'ace-3' });
  assert.equal(reads, 4);
  assert.equal(result.selectedExitNodeIp, '100.115.48.3');
  assert.equal(result.activeExitNodeOnline, true);
  assert.deepEqual(manager.resolveSocksUpstream('a', '100.115.48.3'), { host: '127.0.0.1', port: 1234 });
});

test('exit node confirmation failure logs relay diagnostics and stays fail-closed until live status recovers', async () => {
  const { manager } = managerHarness();
  const warnings = [];
  manager.logger = { warn: (msg) => warnings.push(String(msg)), log: () => {} };
  manager.manifest.accounts.a = { accountId: 'a', enabled: true, exitNodeIp: '100.115.48.3', exitNodeName: 'ace-3' };
  manager.runTailscaleCli = async () => ({ stdout: '', stderr: '' });

  let online = false;
  manager.readRawStatus = async () => ({
    backendState: 'Running',
    selfRelay: 'sfo',
    activeExitNodeIp: '100.115.48.3',
    activeExitNodeOnline: online,
    exitNodes: [{ ip: '100.115.48.3', hostName: 'ace-3', online: true, relay: 'lax', curAddr: undefined }],
  });

  await assert.rejects(
    manager.ensureConnected('a', { exitNodeIp: '100.115.48.3', persist: false }),
    /not confirmed online/i,
  );
  assert.equal(manager.resolveSocksUpstream('a', '100.115.48.3'), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /selfRelay=sfo/);
  assert.match(warnings[0], /peerRelay=lax/);
  assert.match(warnings[0], /activeOnline=false/);

  // Still offline -> getStatus must remain fail-closed.
  await manager.getStatus('a');
  assert.equal(manager.resolveSocksUpstream('a', '100.115.48.3'), null);

  // Once live tailscaled status confirms the saved exit node is online again, getStatus self-heals routing.
  online = true;
  await manager.getStatus('a');
  assert.deepEqual(manager.resolveSocksUpstream('a', '100.115.48.3'), { host: '127.0.0.1', port: 1234 });
});

test('getStatus revokes SOCKS routing fail-closed if live tailscaled loses or changes exit node', async () => {
  const { manager, entry } = managerHarness();
  entry.exitNodeIp = '100.115.48.3';
  manager.manifest.accounts.a = { accountId: 'a', enabled: true, exitNodeIp: '100.115.48.3', exitNodeName: 'ace-3' };

  // Exit node cleared externally -> must revoke immediately.
  manager.readRawStatus = async () => ({
    backendState: 'Running',
    activeExitNodeIp: undefined,
    activeExitNodeOnline: undefined,
    exitNodes: [],
  });
  await manager.getStatus('a');
  assert.equal(manager.resolveSocksUpstream('a', '100.115.48.3'), null);
  assert.equal(manager.resolveSocksUpstream('a'), null);

  // Restore confirmed state, then simulate switch to unexpected exit node -> must revoke.
  entry.exitNodeIp = '100.115.48.3';
  manager.readRawStatus = async () => ({
    backendState: 'Running',
    activeExitNodeIp: '100.64.0.99',
    activeExitNodeOnline: true,
    exitNodes: [],
  });
  await manager.getStatus('a');
  assert.equal(manager.resolveSocksUpstream('a', '100.115.48.3'), null);
  assert.equal(manager.resolveSocksUpstream('a'), null);
});

test('empty or whitespace confirm env vars fall back to safe defaults', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), 'ts-gw-env-'));
  const prevTimeout = process.env.TAILSCALE_EXIT_NODE_CONFIRM_TIMEOUT_MS;
  const prevPoll = process.env.TAILSCALE_EXIT_NODE_CONFIRM_POLL_MS;
  t.after(() => {
    if (prevTimeout === undefined) delete process.env.TAILSCALE_EXIT_NODE_CONFIRM_TIMEOUT_MS;
    else process.env.TAILSCALE_EXIT_NODE_CONFIRM_TIMEOUT_MS = prevTimeout;
    if (prevPoll === undefined) delete process.env.TAILSCALE_EXIT_NODE_CONFIRM_POLL_MS;
    else process.env.TAILSCALE_EXIT_NODE_CONFIRM_POLL_MS = prevPoll;
    rmSync(stateRoot, { recursive: true, force: true });
  });

  process.env.TAILSCALE_EXIT_NODE_CONFIRM_TIMEOUT_MS = '   ';
  process.env.TAILSCALE_EXIT_NODE_CONFIRM_POLL_MS = '';
  const manager = new TailscaleInstanceManager({ stateRoot });
  assert.equal(manager.exitNodeConfirmTimeoutMs, 12_000);
  assert.equal(manager.exitNodeConfirmPollMs, 300);
});

test('parseTailscaleStatusJson includes relay and direct address diagnostics', () => {
  const parsed = parseTailscaleStatusJson({
    BackendState: 'Running',
    Health: ['derp warning'],
    Self: { HostName: 'fishagent-a', TailscaleIPs: ['100.65.210.68'], Relay: 'sfo' },
    ExitNodeStatus: { TailscaleIPs: ['100.115.48.3/32'], Online: true },
    Peer: {
      p1: { ID: 'id1', HostName: 'ace-3', OS: 'android', TailscaleIPs: ['100.115.48.3'], Online: true, ExitNodeOption: true, ExitNode: true, Relay: 'lax', CurAddr: '' },
    },
  });
  assert.equal(parsed.selfRelay, 'sfo');
  assert.deepEqual(parsed.health, ['derp warning']);
  assert.equal(parsed.exitNodes[0].relay, 'lax');
  assert.equal(parsed.exitNodes[0].curAddr, undefined);
});

test('derp-verifier uses dedicated fixed socket path and is never exposed as a SOCKS5 upstream', async () => {
  const { manager } = managerHarness();
  manager.accountsRoot = '/var/lib/tailscale-gateway/accounts';
  manager.socketsRoot = '/var/lib/tailscale-gateway/sockets';
  const verifierPaths = manager.pathsForAccount(DERP_VERIFIER_INSTANCE_ID);
  assert.equal(verifierPaths.hostname, 'fishagent-derp-verifier');
  assert.match(verifierPaths.socketPath, /derp-verifier\.sock$/);

  const verifierEntry = {
    accountId: DERP_VERIFIER_INSTANCE_ID,
    hostname: verifierPaths.hostname,
    socketPath: verifierPaths.socketPath,
    socksPort: 4321,
    child: { exitCode: null, killed: false, kill: () => {} },
    exitNodeIp: '100.64.0.1',
  };
  manager.instances.set(DERP_VERIFIER_INSTANCE_ID, verifierEntry);
  assert.equal(manager.resolveSocksUpstream(DERP_VERIFIER_INSTANCE_ID), null);
  assert.equal(manager.resolveSocksUpstream(DERP_VERIFIER_INSTANCE_ID, '100.64.0.1'), null);

  manager.ensureDaemonRunning = async () => verifierEntry;
  manager.runTailscaleCli = async () => ({ stdout: '', stderr: '' });
  let connected = false;
  manager.readRawStatus = async () => (connected
    ? { backendState: 'Running', selfIp: '100.88.0.20', selfHostName: 'fishagent-derp-verifier', selfRelay: 'cn', exitNodes: [] }
    : { backendState: 'NeedsLogin', authUrl: 'https://login.tailscale.com/a/demo-verifier', exitNodes: [] });

  const initial = await manager.getDerpVerifierStatus();
  assert.equal(initial.running, false);
  assert.match(initial.socketPath, /active-verifier\.sock$/);

  connected = true;
  const ensured = await manager.ensureDerpVerifier({ authKey: 'tskey-auth-demo' });
  assert.equal(ensured.running, true);
  assert.equal(ensured.selfIp, '100.88.0.20');
  assert.equal(manager.manifest.derpVerifier?.enabled, true);

  await manager.stopDerpVerifier({ purgeState: false });
  assert.equal(manager.manifest.derpVerifier?.enabled, false);
});

test('getDerpVerifierStatus automatically reuses a live account Tailnet instance without requiring a second auth', async () => {
  const { manager } = managerHarness();
  manager.socketsRoot = '/var/lib/tailscale-gateway/sockets';
  manager.readRawStatus = async () => ({
    backendState: 'Running',
    selfIp: '100.65.210.68',
    selfHostName: 'fishagent-acc-a',
    selfRelay: 'cn',
    exitNodes: [],
  });
  const status = await manager.getDerpVerifierStatus();
  assert.equal(status.running, true);
  assert.equal(status.sharedFromAccount, true);
  assert.equal(status.selfIp, '100.65.210.68');
  assert.match(status.socketPath, /active-verifier\.sock$/);
});

test('selectActiveVerifierTarget prefers authenticated Running instance over NeedsLogin verifier and clears on shutdown', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ts-verifier-sel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sockVerifier = path.join(dir, 'derp-verifier.sock');
  const sockAccount = path.join(dir, 'acc-2.sock');
  writeFileSync(sockVerifier, '');
  writeFileSync(sockAccount, '');

  const { manager } = managerHarness();
  manager.socketsRoot = dir;
  manager.instances = new Map([
    [DERP_VERIFIER_INSTANCE_ID, { accountId: DERP_VERIFIER_INSTANCE_ID, socketPath: sockVerifier, backendState: 'NeedsLogin', child: { exitCode: null, killed: false, kill: () => {} } }],
    ['acc-2', { accountId: 'acc-2', socketPath: sockAccount, backendState: 'Running', child: { exitCode: null, killed: false, kill: () => {} } }],
  ]);

  const picked = manager.selectActiveVerifierTarget();
  assert.equal(picked?.accountId, 'acc-2');

  await manager.shutdown();
  assert.equal(manager.selectActiveVerifierTarget(), undefined);
});
