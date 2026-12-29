import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BuiltInDerpServerManager,
  DerpServerValidationError,
  isPublicIpv4,
  probeStunEndpoint,
  readSelfSignedCertInfo,
} from './derp-server.mjs';
import { createGatewayServers } from './server.mjs';

function encodeDerLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), encodeDerLen(content.length), content]);
}

function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(bytes) {
  return derTag(0x06, Buffer.from(bytes));
}

function derInt(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from([buf]);
  const prefixed = bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes;
  return derTag(0x02, prefixed);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const text = `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(text, 'ascii'));
}

function createTestSelfSignedPem(commonName, notBefore, notAfter) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const ed25519Alg = derSeq(derOid([0x2b, 0x65, 0x70])); // 1.3.101.112
  const cnAttr = derSeq(derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from(commonName, 'utf8')));
  const name = derSeq(derSet(cnAttr));
  const version = derTag(0xa0, derInt(2));
  const serial = derInt(crypto.randomBytes(8));
  const validity = derSeq(derUtcTime(notBefore), derUtcTime(notAfter));
  const tbs = derSeq(version, serial, ed25519Alg, name, validity, name, spkiDer);
  const sig = crypto.sign(null, tbs, privateKey);
  const certDer = derSeq(tbs, ed25519Alg, derBitString(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

function createFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.kill = (signal = 'SIGTERM') => {
    if (child.exitCode !== null) return;
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit('exit', 0, signal));
  };
  return child;
}

test('isPublicIpv4 allows public unicast IPv4 and rejects private/loopback/reserved ranges', () => {
  assert.equal(isPublicIpv4('124.222.234.35'), true);
  assert.equal(isPublicIpv4('1.1.1.1'), true);
  assert.equal(isPublicIpv4('8.8.8.8'), true);

  for (const invalid of [
    '',
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.10',
    '100.64.0.1',
    '100.115.48.3',
    '169.254.169.254',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '203.0.113.10',
    '01.2.3.4',
    'example.com',
    '2001:db8::1',
  ]) {
    assert.equal(isPublicIpv4(invalid), false, `expected ${invalid} to be rejected`);
  }
});

test('BuiltInDerpServerManager validates IP, rotates expired cert, spawns derper with verify-clients, and probes two layers', async () => {
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), 'derp-server-test-'));
  try {
    const publicIp = '124.222.234.35';
    const certsDir = path.join(stateRoot, 'derp-certs');
    const expiredPem = createTestSelfSignedPem(publicIp, new Date('2020-01-01T00:00:00Z'), new Date('2021-01-01T00:00:00Z'));
    const freshPem = createTestSelfSignedPem(publicIp, new Date('2026-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'));
    const freshExpected = new crypto.X509Certificate(freshPem);
    const expectedCertName = `sha256-raw:${crypto.createHash('sha256').update(freshExpected.raw).digest('hex')}`;

    const spawnedArgs = [];
    let probePublicMode = 'reachable';
    let probeStunOk = true;
    let fetchCount = 0;

    const manager = new BuiltInDerpServerManager({
      stateRoot,
      derpPort: 8443,
      stunPort: 3478,
      isVerifierReady: () => true,
      readyTimeoutMs: 2_000,
      readyPollMs: 20,
      fetchImpl: async () => {
        fetchCount += 1;
        return { ok: true, text: async () => `${publicIp}\n` };
      },
      spawnImpl: (_bin, args) => {
        spawnedArgs.push(args);
        const child = createFakeChild();
        const timer = setTimeout(() => {
          if (child.exitCode !== null) return;
          writeFileSync(path.join(certsDir, `${publicIp}.crt`), freshPem, 'utf8');
          writeFileSync(path.join(certsDir, `${publicIp}.key`), 'PRIVATE-KEY', 'utf8');
        }, 25);
        child.once('exit', () => clearTimeout(timer));
        return child;
      },
      probeTlsImpl: async ({ host, expectedCertName: exp }) => {
        if (host === '127.0.0.1') {
          return { reachable: true, certMatched: exp === expectedCertName, actualCertName: expectedCertName, latencyMs: 3 };
        }
        if (probePublicMode === 'reachable') {
          return { reachable: true, certMatched: exp === expectedCertName, actualCertName: expectedCertName, latencyMs: 18 };
        }
        if (probePublicMode === 'mismatch') {
          return { reachable: true, certMatched: false, actualCertName: 'sha256-raw:0000', latencyMs: 15 };
        }
        return { reachable: false, certMatched: false, latencyMs: 5000, errorMessage: 'TLS connection timed out' };
      },
      probeStunImpl: async () => (
        probeStunOk
          ? { reachable: true, latencyMs: 4 }
          : { reachable: false, latencyMs: 3000, errorMessage: 'STUN UDP timed out' }
      ),
    });

    // Public IP detection is cached within TTL
    const initial1 = await manager.getStatus();
    const initial2 = await manager.getStatus();
    assert.equal(initial1.running, false);
    assert.equal(initial1.detectedPublicIp, publicIp);
    assert.equal(initial2.detectedPublicIp, publicIp);
    assert.equal(fetchCount, 1);

    // Reject private IP
    await assert.rejects(() => manager.start({ publicIp: '192.168.1.1' }), DerpServerValidationError);

    // Place an expired cert and verify start() rotates it
    writeFileSync(path.join(certsDir, `${publicIp}.crt`), expiredPem, 'utf8');
    writeFileSync(path.join(certsDir, `${publicIp}.key`), 'OLD-KEY', 'utf8');
    assert.equal(readSelfSignedCertInfo(path.join(certsDir, `${publicIp}.crt`)).expired, true);

    const started = await manager.start({ publicIp });
    assert.equal(started.running, true);
    assert.equal(started.enabled, true);
    assert.equal(started.publicIp, publicIp);
    assert.equal(started.derpPort, 8443);
    assert.equal(started.stunPort, 3478);
    assert.equal(started.certName, expectedCertName);
    assert.equal(started.verifierReady, true);
    assert.ok(started.certExpiresAt);

    // Verify exact derper CLI flags
    assert.equal(spawnedArgs.length, 1);
    assert.ok(spawnedArgs[0].includes(`-hostname=${publicIp}`));
    assert.ok(spawnedArgs[0].includes('-a=:8443'));
    assert.ok(spawnedArgs[0].includes('-http-port=-1'));
    assert.ok(spawnedArgs[0].includes('-stun'));
    assert.ok(spawnedArgs[0].includes('-stun-port=3478'));
    assert.ok(spawnedArgs[0].includes('-certmode=manual'));
    assert.ok(spawnedArgs[0].includes('-verify-clients'));
    assert.ok(spawnedArgs[0].some((arg) => arg.startsWith('-socket=') && arg.endsWith('active-verifier.sock')));

    // Probe: TCP + STUN both reachable
    const p1 = await manager.probe();
    assert.equal(p1.status, 'reachable');
    assert.equal(p1.localListening, true);
    assert.equal(p1.publicReachable, true);
    assert.equal(p1.certMatched, true);
    assert.equal(p1.stunReachable, true);
    assert.match(p1.message, /TCP 8443.*UDP 3478/);

    // Probe: TCP reachable but UDP STUN timed out
    probeStunOk = false;
    const p1b = await manager.probe();
    assert.equal(p1b.status, 'inconclusive');
    assert.equal(p1b.publicReachable, true);
    assert.equal(p1b.certMatched, true);
    assert.equal(p1b.stunReachable, false);
    assert.match(p1b.message, /UDP 3478/);
    probeStunOk = true;

    // Probe: NAT hairpinning inconclusive
    probePublicMode = 'timeout';
    const p2 = await manager.probe();
    assert.equal(p2.status, 'inconclusive');
    assert.equal(p2.localListening, true);
    assert.equal(p2.publicReachable, false);
    assert.equal(p2.certMatched, true);

    // Probe: cert mismatch
    probePublicMode = 'mismatch';
    const p3 = await manager.probe();
    assert.equal(p3.status, 'unreachable');
    assert.equal(p3.certMatched, false);

    // Shutdown preserves enabled=true in config so restore() can bring it back
    await manager.shutdown();
    assert.equal(manager.isRunning(), false);
    const persisted = JSON.parse(readFileSync(path.join(stateRoot, 'derp-config.json'), 'utf8'));
    assert.equal(persisted.enabled, true);

    await manager.restore();
    assert.equal(manager.isRunning(), true);

    // Stop persists enabled=false
    const stopped = await manager.stop();
    assert.equal(stopped.running, false);
    assert.equal(stopped.enabled, false);
    const persistedStopped = JSON.parse(readFileSync(path.join(stateRoot, 'derp-config.json'), 'utf8'));
    assert.equal(persistedStopped.enabled, false);
    assert.equal(existsSync(path.join(certsDir, `${publicIp}.crt`)), true);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('BuiltInDerpServerManager fails fast when derper exits prematurely', async () => {
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), 'derp-server-fail-'));
  try {
    const manager = new BuiltInDerpServerManager({
      stateRoot,
      readyTimeoutMs: 2_000,
      readyPollMs: 20,
      spawnImpl: () => {
        const child = createFakeChild();
        setTimeout(() => {
          child.stderr.emit('data', Buffer.from('address already in use'));
          child.exitCode = 1;
          child.emit('exit', 1, null);
        }, 15);
        return child;
      },
    });
    await assert.rejects(() => manager.start({ publicIp: '124.222.234.35' }), /address already in use/);
    assert.equal(manager.isRunning(), false);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('gateway HTTP server exposes /v1/derp-server/* routes with token auth and 400 validation errors', async () => {
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), 'derp-server-http-'));
  const publicIp = '124.222.234.35';
  const freshPem = createTestSelfSignedPem(publicIp, new Date('2026-01-01T00:00:00Z'), new Date('2030-01-01T00:00:00Z'));
  const certsDir = path.join(stateRoot, 'derp-certs');
  const derpServer = new BuiltInDerpServerManager({
    stateRoot,
    readyTimeoutMs: 2_000,
    readyPollMs: 20,
    isVerifierReady: () => true,
    spawnImpl: () => {
      const child = createFakeChild();
      setTimeout(() => {
        writeFileSync(path.join(certsDir, `${publicIp}.crt`), freshPem, 'utf8');
        writeFileSync(path.join(certsDir, `${publicIp}.key`), 'KEY', 'utf8');
      }, 10);
      return child;
    },
    probeTlsImpl: async ({ expectedCertName }) => ({
      reachable: true,
      certMatched: Boolean(expectedCertName),
      actualCertName: expectedCertName,
      latencyMs: 5,
    }),
    probeStunImpl: async () => ({
      reachable: true,
      latencyMs: 3,
    }),
  });

  const fakeManager = {
    hasDefaultAuthKey: () => false,
    instances: new Map(),
    resolveSocksUpstream: () => null,
  };
  const { httpServer, socksServer } = createGatewayServers({
    manager: fakeManager,
    derpServer,
    token: 'secret-token',
    logger: { error() {}, warn() {}, log() {} },
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { 'x-gateway-token': 'secret-token', 'content-type': 'application/json' };

  try {
    const unauth = await fetch(`${baseUrl}/v1/derp-server/status`);
    assert.equal(unauth.status, 401);

    const badStart = await fetch(`${baseUrl}/v1/derp-server/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ publicIp: '10.0.0.5' }),
    });
    assert.equal(badStart.status, 400);

    const startRes = await fetch(`${baseUrl}/v1/derp-server/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ publicIp }),
    });
    assert.equal(startRes.status, 200);
    const startBody = await startRes.json();
    assert.equal(startBody.running, true);
    assert.match(startBody.certName, /^sha256-raw:[0-9a-f]{64}$/);

    const probeRes = await fetch(`${baseUrl}/v1/derp-server/probe`, { method: 'POST', headers });
    assert.equal(probeRes.status, 200);
    const probeBody = await probeRes.json();
    assert.equal(probeBody.status, 'reachable');

    const stopRes = await fetch(`${baseUrl}/v1/derp-server/stop`, { method: 'POST', headers });
    assert.equal(stopRes.status, 200);
    const stopBody = await stopRes.json();
    assert.equal(stopBody.running, false);
  } finally {
    await derpServer.shutdown();
    httpServer.close();
    socksServer.close();
    rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('probeStunEndpoint sends Tailscale-compatible STUN Binding Request (SOFTWARE + FINGERPRINT) and validates matching transaction ID', async () => {
  const server = dgram.createSocket('udp4');
  let receivedReq;
  server.on('message', (msg, rinfo) => {
    receivedReq = Buffer.from(msg);
    const resp = Buffer.alloc(20);
    resp.writeUInt16BE(0x0101, 0); // Binding Success Response
    resp.writeUInt16BE(0x0000, 2);
    resp.writeUInt32BE(0x2112a442, 4);
    msg.subarray(8, 20).copy(resp, 8);
    server.send(resp, rinfo.port, rinfo.address);
  });
  await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await probeStunEndpoint({ host: '127.0.0.1', port, timeoutMs: 1_500 });
    assert.equal(res.reachable, true);
    assert.equal(receivedReq.length, 40);
    assert.equal(receivedReq.readUInt16BE(0), 0x0001);
    assert.equal(receivedReq.readUInt16BE(2), 20);
    assert.equal(receivedReq.readUInt32BE(4), 0x2112a442);
    assert.equal(receivedReq.readUInt16BE(20), 0x8022); // SOFTWARE
    assert.equal(receivedReq.subarray(24, 32).toString('ascii'), 'tailnode');
    assert.equal(receivedReq.readUInt16BE(32), 0x8028); // FINGERPRINT
  } finally {
    server.close();
  }
});
