import http from 'node:http';
import https from 'node:https';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let importModule = () => import('../ssrf');

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock('node:dns');
  vi.unstubAllGlobals();
});

describe('checkIp', () => {
  it.each(['8.8.8.8', '1.1.1.1', '2001:4860:4860::8888', '2606:4700:4700::1111'])(
    'allows public address %s',
    async ip => {
      let { checkIp } = await importModule();
      expect(checkIp(ip)).toBe(true);
    }
  );

  it.each([
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '127.0.0.1',
    '::1',
    '169.254.1.1',
    'fe80::1',
    '224.0.0.1',
    'ff02::1',
    '255.255.255.255',
    'fc00::1',
    '0.0.0.0',
    '::',
    '::ffff:127.0.0.1'
  ])('blocks private/reserved address %s', async ip => {
    let { checkIp } = await importModule();
    expect(checkIp(ip)).toBe(false);
  });

  it.each(['not-an-ip', 'example.com', '300.300.300.300', ''])(
    'passes through invalid input %s',
    async value => {
      let { checkIp } = await importModule();
      expect(checkIp(value)).toBe(true);
    }
  );
});

describe('getAxiosSsrfFilter', () => {
  it('returns an http agent and an https agent', async () => {
    let { getAxiosSsrfFilter } = await importModule();
    let config = getAxiosSsrfFilter('https://example.com/hook');

    expect(config.httpAgent).toBeInstanceOf(http.Agent);
    expect(config.httpAgent).not.toBeInstanceOf(https.Agent);
    expect(config.httpsAgent).toBeInstanceOf(https.Agent);
  });

  it.each([
    'http://127.0.0.1/hook',
    'http://[::1]/hook',
    'http://[::ffff:127.0.0.1]/hook',
    'http://2130706433/hook',
    'https://10.0.0.1/hook'
  ])('refuses the private address in %s', async url => {
    let { getAxiosSsrfFilter } = await importModule();
    expect(() => getAxiosSsrfFilter(url)).toThrow(/is blocked/);
  });

  it.each([{ hostname: '127.0.0.1' }, { hostname: '[::1]' }, { host: '169.254.169.254' }])(
    'refuses a redirect to %o',
    async target => {
      let { getAxiosSsrfFilter } = await importModule();
      let { beforeRedirect } = getAxiosSsrfFilter('https://example.com/hook');

      expect(() => beforeRedirect(target)).toThrow(/is blocked/);
    }
  );

  it('allows a redirect to a public address or hostname', async () => {
    let { getAxiosSsrfFilter } = await importModule();
    let { beforeRedirect } = getAxiosSsrfFilter('https://example.com/hook');

    expect(() => beforeRedirect({ hostname: '8.8.8.8' })).not.toThrow();
    expect(() => beforeRedirect({ hostname: 'example.org' })).not.toThrow();
  });

  it('refuses to send on a runtime that ignores the agent hook', async () => {
    vi.stubGlobal('process', { ...process, versions: { ...process.versions, bun: '1.3.9' } });
    let { getAxiosSsrfFilter } = await importModule();

    expect(() => getAxiosSsrfFilter('https://example.com/hook')).toThrow(
      'Sending webhooks requires Bun 1.4 or newer'
    );
  });
});

describe('runtimeHonorsAgentHooks', () => {
  it('requires Bun 1.4 or newer', async () => {
    let { runtimeHonorsAgentHooks } = await importModule();

    expect(runtimeHonorsAgentHooks(undefined)).toBe(true);
    expect(runtimeHonorsAgentHooks('1.4.0')).toBe(true);
    expect(runtimeHonorsAgentHooks('2.0.0')).toBe(true);
    expect(runtimeHonorsAgentHooks('1.3.9')).toBe(false);
  });
});

describe('connect-time enforcement', () => {
  let hits: string[] = [];
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.end('reached');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  afterAll(() => {
    server.close();
  });

  beforeEach(() => {
    hits = [];
  });

  let resolveTo = (addresses: string[]) => {
    vi.doMock('node:dns', async importOriginal => ({
      ...(await importOriginal<object>()),
      lookup: (_hostname: string, _options: unknown, callback: any) =>
        callback(
          null,
          addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }))
        )
    }));
  };

  let send = async (url: string) => {
    let { getAxiosSsrfFilter } = await importModule();
    let { default: axios } = await import('axios');
    return axios.post(url, '{}', { maxRedirects: 5, ...getAxiosSsrfFilter(url) });
  };

  it('never connects to a hostname that resolves to a private address', async () => {
    resolveTo(['127.0.0.1']);

    let error = await send(`http://hook.test:${port}/hook`).catch(e => e);

    expect(error.message).toMatch(/Call to 127\.0\.0\.1 is blocked/);
    expect(hits).toEqual([]);
  });

  it('refuses a hostname if any of its addresses is private', async () => {
    resolveTo(['8.8.8.8', '127.0.0.1']);

    let error = await send(`http://hook.test:${port}/hook`).catch(e => e);

    expect(error.message).toMatch(/Call to 127\.0\.0\.1 is blocked/);
    expect(hits).toEqual([]);
  });
});
