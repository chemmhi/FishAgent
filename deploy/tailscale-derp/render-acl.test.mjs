import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDerpMapSnippet } from './render-acl.mjs';

test('buildDerpMapSnippet generates valid Tailscale ACL derpMap with defaults', () => {
  const result = buildDerpMapSnippet({
    domain: 'derp.chemhi.top',
    ipv4: '124.222.234.35',
  });
  assert.deepEqual(result, {
    derpMap: {
      OmitDefaultRegions: false,
      Regions: {
        '900': {
          RegionID: 900,
          RegionCode: 'cn',
          RegionName: 'China-SelfHosted',
          Nodes: [
            {
              Name: '900a',
              RegionID: 900,
              HostName: 'derp.chemhi.top',
              IPv4: '124.222.234.35',
              DERPPort: 8443,
              STUNPort: 3478,
            },
          ],
        },
      },
    },
  });
});

test('buildDerpMapSnippet omits IPv4 when unset and supports custom region/ports', () => {
  const result = buildDerpMapSnippet({
    domain: 'relay.fishagent.cn',
    derpPort: '18443',
    stunPort: '13478',
    regionId: '901',
    regionCode: 'sh',
    regionName: 'Shanghai-DERP',
    omitDefaultRegions: 'true',
  });
  assert.equal(result.derpMap.OmitDefaultRegions, true);
  assert.equal(result.derpMap.Regions['901'].Nodes[0].DERPPort, 18443);
  assert.equal(result.derpMap.Regions['901'].Nodes[0].STUNPort, 13478);
  assert.equal('IPv4' in result.derpMap.Regions['901'].Nodes[0], false);
});

test('buildDerpMapSnippet rejects placeholder domain, invalid IPv4, and out-of-range region ID', () => {
  assert.throws(() => buildDerpMapSnippet({ domain: 'derp.example.com' }), /DERP_DOMAIN/);
  assert.throws(() => buildDerpMapSnippet({ domain: 'derp.chemhi.top', ipv4: 'not-an-ip' }), /DERP_IPV4/);
  assert.throws(() => buildDerpMapSnippet({ domain: 'derp.chemhi.top', regionId: 899 }), /DERP_REGION_ID/);
  assert.throws(() => buildDerpMapSnippet({ domain: 'derp.chemhi.top', derpPort: 70000 }), /DERP_PORT/);
});

test('CLI env file takes precedence over stale or empty process.env values', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'derp-acl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = path.join(dir, '.env');
  writeFileSync(envFile, [
    'DERP_DOMAIN=derp.chemhi.top',
    'DERP_IPV4=124.222.234.35',
    'DERP_PORT=9443',
    'DERP_STUN_PORT=3478',
    'DERP_REGION_ID=905',
    'DERP_REGION_CODE=cn-gz',
    'DERP_REGION_NAME="Guangzhou-DERP"',
    'DERP_OMIT_DEFAULT_REGIONS=false',
  ].join('\n'), 'utf8');

  const scriptPath = fileURLToPath(new URL('./render-acl.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [scriptPath, envFile], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DERP_DOMAIN: 'stale.invalid',
      DERP_IPV4: '',
      DERP_PORT: '1',
    },
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.derpMap.Regions['905'].RegionCode, 'cn-gz');
  assert.equal(parsed.derpMap.Regions['905'].RegionName, 'Guangzhou-DERP');
  assert.equal(parsed.derpMap.Regions['905'].Nodes[0].HostName, 'derp.chemhi.top');
  assert.equal(parsed.derpMap.Regions['905'].Nodes[0].IPv4, '124.222.234.35');
  assert.equal(parsed.derpMap.Regions['905'].Nodes[0].DERPPort, 9443);
});

test('docker-compose.yml validates in both default mode and verify sidecar profile', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const composeFile = path.join(dir, 'docker-compose.yml');
  const envFile = path.join(dir, '.env.example');

  const defaultConfig = JSON.parse(execFileSync('docker', [
    'compose', '--env-file', envFile, '-f', composeFile, 'config', '--format', 'json',
  ], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.deepEqual(Object.keys(defaultConfig.services), ['tailscale-derp']);
  assert.equal(defaultConfig.services['tailscale-derp'].environment.DERP_VERIFY_CLIENTS, 'true');

  const verifyConfig = JSON.parse(execFileSync('docker', [
    'compose', '--env-file', envFile, '-f', composeFile, '--profile', 'verify', 'config', '--format', 'json',
  ], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.equal(Boolean(verifyConfig.services['tailscale-auth']), true);
  assert.equal(Boolean(verifyConfig.services['tailscale-derp']), true);
  assert.equal(verifyConfig.services['tailscale-auth'].environment.TS_USERSPACE, 'true');
  assert.equal(verifyConfig.services['tailscale-auth'].environment.TS_SOCKET, '/var/run/tailscale/tailscaled.sock');
});
