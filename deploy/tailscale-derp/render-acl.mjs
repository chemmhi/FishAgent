import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function parseEnvFile(filePath) {
  const result = {};
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function parsePort(raw, name, fallback) {
  const text = raw === undefined || raw === '' ? String(fallback) : String(raw).trim();
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535 (got "${text}")`);
  }
  return port;
}

export function buildDerpMapSnippet(config) {
  const domain = String(config.domain ?? '').trim().toLowerCase();
  if (!domain || domain === 'derp.example.com' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain)) {
    throw new Error('DERP_DOMAIN must be a valid domain name (e.g. derp.yourdomain.com), not the example placeholder');
  }

  const ipv4 = String(config.ipv4 ?? '').trim();
  if (ipv4 && isIP(ipv4) !== 4) {
    throw new Error(`DERP_IPV4 must be a valid IPv4 address when set (got "${ipv4}")`);
  }

  const derpPort = parsePort(config.derpPort, 'DERP_PORT', 8443);
  const stunPort = parsePort(config.stunPort, 'DERP_STUN_PORT', 3478);

  const regionIdRaw = config.regionId === undefined || config.regionId === '' ? 900 : Number(config.regionId);
  if (!Number.isInteger(regionIdRaw) || regionIdRaw < 900 || regionIdRaw > 999) {
    throw new Error(`DERP_REGION_ID must be an integer between 900 and 999 (got "${config.regionId}")`);
  }

  const regionCode = String(config.regionCode ?? 'cn').trim() || 'cn';
  const regionName = String(config.regionName ?? 'China-SelfHosted').trim() || 'China-SelfHosted';
  const omitDefaultRegions = String(config.omitDefaultRegions ?? 'false').trim().toLowerCase() === 'true';

  const node = {
    Name: `${regionIdRaw}a`,
    RegionID: regionIdRaw,
    HostName: domain,
    DERPPort: derpPort,
    STUNPort: stunPort,
  };
  if (ipv4) {
    node.IPv4 = ipv4;
  }

  return {
    derpMap: {
      OmitDefaultRegions: omitDefaultRegions,
      Regions: {
        [String(regionIdRaw)]: {
          RegionID: regionIdRaw,
          RegionCode: regionCode,
          RegionName: regionName,
          Nodes: [node],
        },
      },
    },
  };
}

function main() {
  const envArg = process.argv[2];
  const envFromFile = envArg ? parseEnvFile(path.resolve(envArg)) : {};
  const merged = envArg ? { ...process.env, ...envFromFile } : { ...process.env };
  const snippet = buildDerpMapSnippet({
    domain: merged.DERP_DOMAIN,
    ipv4: merged.DERP_IPV4,
    derpPort: merged.DERP_PORT,
    stunPort: merged.DERP_STUN_PORT,
    regionId: merged.DERP_REGION_ID,
    regionCode: merged.DERP_REGION_CODE,
    regionName: merged.DERP_REGION_NAME,
    omitDefaultRegions: merged.DERP_OMIT_DEFAULT_REGIONS,
  });
  process.stdout.write(`${JSON.stringify(snippet, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[render-acl] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
