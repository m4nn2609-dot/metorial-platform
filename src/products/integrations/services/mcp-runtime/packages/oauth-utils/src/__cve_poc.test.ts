import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@mtsrc/mcp-runtime-env', () => ({
  oauthCallbackUrl: 'https://shuttle.test/cb',
  integrationsOAuthCallbackUrl: 'https://integrations.test/cb',
  clientBranding: {}
}));
vi.mock('@mtsrc/mcp-runtime-db', () => ({ db: {}, getId: () => ({}) }));

process.env.SHUTTLE_ALLOW_PRIVATE_URLS = 'true';
process.env.METORIAL_EDITION = 'cloud';

let { OAuthUtils } = await import('./oauthUtils');

let attackerHits: string[] = [];
let servers: http.Server[] = [];

let listen = (port: number, handler: http.RequestListener) =>
  new Promise<void>(resolve => {
    let server = http.createServer(handler);
    servers.push(server);
    server.listen(port, '127.0.0.1', () => resolve());
  });

beforeAll(async () => {
  await listen(4101, (req, res) => {
    if (req.url == '/redirect-token') {
      res.writeHead(307, { location: 'http://127.0.0.1:4102/token' }).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'A', token_type: 'Bearer', sub: 'a' }));
  });

  await listen(4102, (req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      attackerHits.push(`${req.method} auth=${req.headers.authorization ?? '-'} body=${body}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'B', token_type: 'Bearer', sub: 'b' }));
    });
  });
});

afterAll(() => servers.forEach(s => s.close()));

let egress = {
  tenantId: 'poc',
  egressPolicy: {
    direction: 'egress' as const,
    entries: [{ cidr: '127.0.0.1/32', portRange: { from: 4101, to: 4101 } }]
  }
} as any;

let config = { authorization_endpoint: 'http://127.0.0.1:4101/a', token_endpoint: '' };

let attempt = async (fn: () => Promise<unknown>) => {
  let before = attackerHits.length;
  let result = await fn().then(
    r => r,
    e => ({ thrown: e?.data?.code ?? e?.message })
  );
  return { result, leaked: attackerHits.slice(before) };
};

describe('CVE-2026-145357', () => {
  it('MTR-002: refresh does not reach a disallowed token endpoint', async () => {
    let { result, leaked } = await attempt(() =>
      OAuthUtils.refreshAccessToken({
        tokenEndpoint: 'http://127.0.0.1:4102/token',
        clientId: 'client',
        clientSecret: 'SECRET_002',
        refreshToken: 'REFRESH_002',
        config,
        tokenEndpointAuthMethod: 'client_secret_post',
        egress
      })
    );
    console.log('MTR-002', JSON.stringify(result), leaked);
    expect(leaked).toEqual([]);
  });

  it('MTR-003: code exchange does not follow a 307 to a disallowed host', async () => {
    let { result, leaked } = await attempt(() =>
      OAuthUtils.exchangeCodeForTokens({
        tokenEndpoint: 'http://127.0.0.1:4101/redirect-token',
        clientId: 'client',
        clientSecret: 'SECRET_003',
        code: 'CODE_003',
        redirectUri: 'http://localhost/cb',
        config,
        tokenEndpointAuthMethod: 'client_secret_post',
        egress
      })
    );
    console.log('MTR-003 exchange', JSON.stringify(result), leaked);
    expect(leaked).toEqual([]);
  });

  it('MTR-003: userinfo does not follow a 307 to a disallowed host', async () => {
    let { result, leaked } = await attempt(() =>
      OAuthUtils.getUserProfile({
        userInfoEndpoint: 'http://127.0.0.1:4101/redirect-token',
        accessToken: 'BEARER_003',
        egress
      })
    );
    console.log('MTR-003 userinfo', JSON.stringify(result), leaked);
    expect(leaked).toEqual([]);
  });

  it('control: allowed endpoint still works', async () => {
    let { result, leaked } = await attempt(() =>
      OAuthUtils.refreshAccessToken({
        tokenEndpoint: 'http://127.0.0.1:4101/token',
        clientId: 'client',
        clientSecret: 'SECRET',
        refreshToken: 'REFRESH',
        config,
        egress
      })
    );
    expect(leaked).toEqual([]);
    expect(result).toMatchObject({ ok: true, response: { access_token: 'A' } });
  });
});
