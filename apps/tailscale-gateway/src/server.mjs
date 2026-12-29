import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { BuiltInDerpServerManager, DerpServerValidationError } from './derp-server.mjs';
import { DERP_VERIFIER_INSTANCE_ID, TailscaleInstanceManager } from './manager.mjs';
import { createSocks5Multiplexer } from './socks5-mux.mjs';

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 256 * 1024) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

export function createGatewayServers({
  manager,
  derpServer,
  token,
  logger = console,
}) {
  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          hasServerAuthKey: manager.hasDefaultAuthKey(),
          activeInstances: manager.instances.size,
        });
        return;
      }

      if (token) {
        const provided = req.headers['x-gateway-token'];
        if (provided !== token) {
          sendJson(res, 401, { error: 'Unauthorized gateway request' });
          return;
        }
      }

      if (req.method === 'GET' && url.pathname === '/v1/derp-verifier/status') {
        const result = await manager.getDerpVerifierStatus();
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/derp-verifier/ensure') {
        const body = await readJsonBody(req);
        const result = await manager.ensureDerpVerifier({
          authKey: typeof body.authKey === 'string' ? body.authKey : undefined,
          persist: body.persist !== false,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'DELETE' && url.pathname === '/v1/derp-verifier') {
        const purgeState = url.searchParams.get('purge') === 'true';
        const result = await manager.stopDerpVerifier({ purgeState });
        sendJson(res, 200, result);
        return;
      }

      if (derpServer && req.method === 'GET' && url.pathname === '/v1/derp-server/status') {
        const result = await derpServer.getStatus();
        sendJson(res, 200, result);
        return;
      }

      if (derpServer && req.method === 'POST' && url.pathname === '/v1/derp-server/start') {
        const body = await readJsonBody(req);
        const result = await derpServer.start({
          publicIp: typeof body.publicIp === 'string' ? body.publicIp : '',
        });
        sendJson(res, 200, result);
        return;
      }

      if (derpServer && req.method === 'POST' && url.pathname === '/v1/derp-server/stop') {
        const result = await derpServer.stop();
        sendJson(res, 200, result);
        return;
      }

      if (derpServer && req.method === 'POST' && url.pathname === '/v1/derp-server/probe') {
        const result = await derpServer.probe();
        sendJson(res, 200, result);
        return;
      }

      const statusMatch = url.pathname.match(/^\/v1\/instances\/([^/]+)\/status$/);
      if (req.method === 'GET' && statusMatch) {
        const accountId = decodeURIComponent(statusMatch[1]);
        if (accountId === DERP_VERIFIER_INSTANCE_ID) {
          sendJson(res, 400, { error: 'Reserved instance id' });
          return;
        }
        const result = await manager.getStatus(accountId);
        sendJson(res, 200, result);
        return;
      }

      const ensureMatch = url.pathname.match(/^\/v1\/instances\/([^/]+)\/ensure$/);
      if (req.method === 'POST' && ensureMatch) {
        const accountId = decodeURIComponent(ensureMatch[1]);
        if (accountId === DERP_VERIFIER_INSTANCE_ID) {
          sendJson(res, 400, { error: 'Reserved instance id' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await manager.ensureConnected(accountId, {
          authKey: typeof body.authKey === 'string' ? body.authKey : undefined,
          exitNodeIp: typeof body.exitNodeIp === 'string' ? body.exitNodeIp : undefined,
          exitNodeName: typeof body.exitNodeName === 'string' ? body.exitNodeName : undefined,
          clearExitNode: body.clearExitNode === true,
          persist: body.persist !== false,
        });
        sendJson(res, 200, result);
        return;
      }

      const deleteMatch = url.pathname.match(/^\/v1\/instances\/([^/]+)$/);
      if (req.method === 'DELETE' && deleteMatch) {
        const accountId = decodeURIComponent(deleteMatch[1]);
        if (accountId === DERP_VERIFIER_INSTANCE_ID) {
          sendJson(res, 400, { error: 'Reserved instance id' });
          return;
        }
        const purgeState = url.searchParams.get('purge') === 'true';
        const result = await manager.stopInstance(accountId, { purgeState });
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    })().catch((error) => {
      if (error instanceof DerpServerValidationError) {
        sendJson(res, error.statusCode, { error: error.message });
        return;
      }
      logger.error?.('[tailscale-gateway:http] request error:', error instanceof Error ? error.message : String(error));
      sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal gateway error' });
    });
  });

  const socksServer = createSocks5Multiplexer({
    token,
    resolveUpstream: (identity) => {
      const separator = identity.lastIndexOf('@');
      if (separator <= 0 || separator === identity.length - 1) return null;
      return manager.resolveSocksUpstream(identity.slice(0, separator), identity.slice(separator + 1));
    },
    logger,
  });

  return { httpServer, socksServer };
}

async function main() {
  const host = process.env.TAILSCALE_GATEWAY_HOST ?? '0.0.0.0';
  const httpPort = Number(process.env.TAILSCALE_GATEWAY_PORT ?? 18090);
  const socksPort = Number(process.env.TAILSCALE_GATEWAY_SOCKS_PORT ?? 18091);
  const token = (process.env.TAILSCALE_GATEWAY_TOKEN ?? '').trim();

  const manager = new TailscaleInstanceManager();
  const derpServer = new BuiltInDerpServerManager({
    stateRoot: manager.stateRoot,
    verifierSocketPath: manager.activeVerifierSocketPath(),
    isVerifierReady: () => manager.isActiveVerifierReady(),
  });
  const { httpServer, socksServer } = createGatewayServers({ manager, derpServer, token });

  await Promise.all([
    new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(httpPort, host, resolve);
    }),
    new Promise((resolve, reject) => {
      socksServer.once('error', reject);
      socksServer.listen(socksPort, host, resolve);
    }),
  ]);

  console.log(`[tailscale-gateway] control http://${host}:${httpPort} socks5://${host}:${socksPort} serverAuthKey=${manager.hasDefaultAuthKey()} derpPort=${derpServer.derpPort}`);
  void manager.restoreAll().then(() => derpServer.restore());

  const stop = async () => {
    httpServer.close();
    socksServer.close();
    await derpServer.shutdown();
    await manager.shutdown();
    process.exit(0);
  };
  process.once('SIGINT', () => void stop());
  process.once('SIGTERM', () => void stop());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error) => {
    console.error('[tailscale-gateway] fatal startup error:', error);
    process.exit(1);
  });
}
