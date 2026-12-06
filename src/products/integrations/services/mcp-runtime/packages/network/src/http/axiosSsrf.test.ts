import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import https from 'https';
import {
  useFreshModules,
  allowPrivateUrls,
  denyPrivateUrls,
  enableSsrfBypass,
  disableSsrfBypass
} from './ssrf.test-helpers';

let importModule = () => import('./axiosSsrf');

useFreshModules();

describe('checkIp', () => {
  beforeEach(disableSsrfBypass);

  describe('default (ssrf protection on)', () => {
    beforeEach(denyPrivateUrls);

    it('blocks private IPv4 addresses', async () => {
      let { checkIp } = await importModule();
      expect(checkIp('10.0.0.1')).toBe(false);
      expect(checkIp('192.168.1.1')).toBe(false);
      expect(checkIp('172.16.0.1')).toBe(false);
    });

    it('blocks loopback addresses', async () => {
      let { checkIp } = await importModule();
      expect(checkIp('127.0.0.1')).toBe(false);
      expect(checkIp('::1')).toBe(false);
    });

    it('allows public unicast addresses', async () => {
      let { checkIp } = await importModule();
      expect(checkIp('8.8.8.8')).toBe(true);
      expect(checkIp('1.1.1.1')).toBe(true);
      expect(checkIp('93.184.216.34')).toBe(true);
    });

    it('allows invalid IP strings (passthrough)', async () => {
      let { checkIp } = await importModule();
      expect(checkIp('not-an-ip')).toBe(true);
    });
  });

  describe('SHUTTLE_ALLOW_PRIVATE_URLS', () => {
    beforeEach(allowPrivateUrls);

    it('allows all IPs including private', async () => {
      let { checkIp } = await importModule();
      expect(checkIp('10.0.0.1')).toBe(true);
      expect(checkIp('192.168.1.1')).toBe(true);
      expect(checkIp('172.16.0.1')).toBe(true);
      expect(checkIp('127.0.0.1')).toBe(true);
      expect(checkIp('::1')).toBe(true);
    });

    it('still allows public IPs', async () => {
      let { checkIp } = await importModule();
      expect(checkIp('8.8.8.8')).toBe(true);
    });
  });
});

describe('ssrfFilter', () => {
  beforeEach(denyPrivateUrls);

  describe('default (ssrf protection on)', () => {
    beforeEach(disableSsrfBypass);

    it('patches createConnection on http agent', async () => {
      let { ssrfFilter } = await importModule();
      let agent = ssrfFilter('http:');

      expect(agent).toBeInstanceOf(http.Agent);
      expect((agent as any).createConnection).not.toBe(http.Agent.prototype.createConnection);
    });

    it('returns https agent for https', async () => {
      let { ssrfFilter } = await importModule();
      let agent = ssrfFilter('https:');
      expect(agent).toBeInstanceOf(https.Agent);
    });
  });

  describe('SHUTTLE_UNSAFE_SSRF_BYPASS', () => {
    beforeEach(enableSsrfBypass);

    it('returns unpatched http agent', async () => {
      let { ssrfFilter } = await importModule();
      let agent = ssrfFilter('http:');

      expect(agent).toBeInstanceOf(http.Agent);
      expect((agent as any).createConnection).toBe(http.Agent.prototype.createConnection);
    });

    it('returns unpatched https agent', async () => {
      let { ssrfFilter } = await importModule();
      let agent = ssrfFilter('https:');

      expect(agent).toBeInstanceOf(https.Agent);
      expect((agent as any).createConnection).toBe(https.Agent.prototype.createConnection);
    });

    it('still enforces an egress policy', async () => {
      let { ssrfFilter } = await importModule();
      let agent = ssrfFilter('http:', { direction: 'egress', entries: [] } as any);

      expect((agent as any).createConnection).not.toBe(http.Agent.prototype.createConnection);
    });
  });
});

describe('getAxiosSsrfFilter', () => {
  beforeEach(denyPrivateUrls);
  beforeEach(disableSsrfBypass);

  it('returns an http agent and an https agent', async () => {
    let { getAxiosSsrfFilter } = await importModule();
    let result = getAxiosSsrfFilter('https://example.com/');

    expect(result.httpAgent).toBeInstanceOf(http.Agent);
    expect(result.httpAgent).not.toBeInstanceOf(https.Agent);
    expect(result.httpsAgent).toBeInstanceOf(https.Agent);
  });
});

describe('egress policy enforcement at connect time', () => {
  beforeEach(allowPrivateUrls);
  beforeEach(disableSsrfBypass);

  let hits: string[] = [];
  let servers: http.Server[] = [];
  let allowedPort = 0;
  let blockedPort = 0;

  let listen = (handler: http.RequestListener) =>
    new Promise<number>(resolve => {
      let server = http.createServer(handler);
      servers.push(server);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port));
    });

  beforeAll(async () => {
    blockedPort = await listen((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.end('blocked');
    });
    allowedPort = await listen((req, res) => {
      if (req.url == '/redirect') {
        res.writeHead(307, { location: `http://127.0.0.1:${blockedPort}/token` }).end();
        return;
      }
      if (req.url?.startsWith('/r?')) {
        let to = new URL(req.url, 'http://localhost').searchParams.get('to')!;
        res.writeHead(307, { location: to }).end();
        return;
      }
      res.end('ok');
    });
  });

  afterAll(() => servers.forEach(server => server.close()));

  beforeEach(() => {
    hits = [];
  });

  afterEach(() => {
    vi.doUnmock('node:dns');
  });

  let policy = () => ({
    direction: 'egress' as const,
    entries: [{ cidr: '127.0.0.1/32', portRange: { from: allowedPort, to: allowedPort } }]
  });

  let resolveTo = (address: string) => {
    vi.doMock('node:dns', async importOriginal => ({
      ...(await importOriginal<object>()),
      lookup: (_hostname: string, _options: unknown, callback: any) =>
        callback(null, [{ address, family: 4 }])
    }));
  };

  let request = async (url: string, opts: { withoutAgentHook?: boolean } = {}) => {
    let { getAxiosSsrfFilter } = await importModule();
    let { default: axios } = await import('axios');
    let options = getAxiosSsrfFilter(url, policy());

    if (opts.withoutAgentHook) {
      options = { ...options, httpAgent: new http.Agent(), httpsAgent: new https.Agent() };
    }

    return axios.post(url, 'secret', { maxRedirects: 5, ...options });
  };

  it('connects to a hostname whose resolved address is allowed', async () => {
    resolveTo('127.0.0.1');

    let response = await request(`http://allowed.test:${allowedPort}/token`);

    expect(response.data).toBe('ok');
  });

  it('refuses a hostname that resolves outside the policy at connect time', async () => {
    resolveTo('192.0.2.10');

    let error = await request(`http://rebind.test:${allowedPort}/token`).catch(e => e);

    expect(error.cause ?? error).toMatchObject({
      data: expect.objectContaining({ code: 'egress_policy_blocked' })
    });
  });

  it('refuses to follow a redirect to a destination outside the policy', async () => {
    let error = await request(`http://127.0.0.1:${allowedPort}/redirect`).catch(e => e);

    expect(error).toBeInstanceOf(Error);
    expect(hits).toEqual([]);
  });

  it('checks a redirected hostname against the port of the new destination', async () => {
    resolveTo('127.0.0.1');

    let error = await request(
      `http://allowed.test:${allowedPort}/r?to=${encodeURIComponent(`http://allowed.test:${blockedPort}/token`)}`
    ).catch(e => e);

    expect(error.cause ?? error).toMatchObject({
      data: expect.objectContaining({ code: 'egress_policy_blocked' })
    });
    expect(hits).toEqual([]);
  });

  it('refuses a redirect to an address outside the policy even without the agent hook', async () => {
    let error = await request(`http://127.0.0.1:${allowedPort}/redirect`, {
      withoutAgentHook: true
    }).catch(e => e);

    expect(error.cause?.cause).toMatchObject({
      data: expect.objectContaining({ code: 'egress_policy_blocked' })
    });
    expect(hits).toEqual([]);
  });

  it('refuses an initial address outside the policy before sending anything', async () => {
    let { getAxiosSsrfFilter } = await importModule();

    expect(() =>
      getAxiosSsrfFilter(`http://127.0.0.1:${blockedPort}/token`, policy())
    ).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({ code: 'egress_policy_blocked' })
      })
    );
  });
});

describe('runtimeHonorsAgentHooks', () => {
  it('requires Bun 1.4 or newer', async () => {
    let { runtimeHonorsAgentHooks } = await importModule();

    expect(runtimeHonorsAgentHooks(undefined)).toBe(true);
    expect(runtimeHonorsAgentHooks('1.4.0')).toBe(true);
    expect(runtimeHonorsAgentHooks('1.4.2')).toBe(true);
    expect(runtimeHonorsAgentHooks('2.0.0')).toBe(true);
    expect(runtimeHonorsAgentHooks('1.3.9')).toBe(false);
    expect(runtimeHonorsAgentHooks('1.2.15')).toBe(false);
  });

  it('refuses to enforce an egress policy on a runtime that ignores the agent hook', async () => {
    denyPrivateUrls();
    disableSsrfBypass();
    vi.stubGlobal('process', { ...process, versions: { ...process.versions, bun: '1.3.9' } });

    try {
      let { getAxiosSsrfFilter } = await importModule();
      let policy = { direction: 'egress', entries: [] } as any;

      expect(() => getAxiosSsrfFilter('https://example.com/token', policy)).toThrow(
        'Enforcing an egress policy requires Bun 1.4 or newer'
      );
      expect(getAxiosSsrfFilter('https://example.com/token')).toHaveProperty('beforeRedirect');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
