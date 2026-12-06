// Source: https://github.com/y-mehta/ssrf-req-filter/blob/master/lib/index.js
// License: https://github.com/y-mehta/ssrf-req-filter/blob/master/LICENSE

import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import type { EgressPolicy } from '../egress/context';
import { assertAddressAllowedByEgressPolicy } from '../network/egressPolicy';

let allowPrivateUrls = process.env.SHUTTLE_ALLOW_PRIVATE_URLS === 'true';
let unsafeSsrfBypass = process.env.SHUTTLE_UNSAFE_SSRF_BYPASS === 'true';

export let checkIp = (ip: string) => {
  if (allowPrivateUrls) return true;
  if (!ipaddr.isValid(ip)) return true;

  try {
    let addr = ipaddr.parse(ip);
    let range = addr.range();
    if (range !== 'unicast') return false; // Private IP Range
  } catch (err) {
    return false;
  }

  return true;
};

let assertAddressAllowed = (d: {
  address: string;
  port: number;
  egressPolicy?: EgressPolicy | null;
}) => {
  if (!unsafeSsrfBypass && !checkIp(d.address)) {
    throw new Error(`Call to ${d.address} is blocked.`);
  }

  assertAddressAllowedByEgressPolicy(d);
};

// Every resolved address is checked and the socket connects to one of exactly those addresses,
// so DNS cannot answer differently between the check and the connection (rebinding).
let createGuardedLookup =
  (assertAddress: (address: string) => void) =>
  (
    hostname: string,
    options: LookupOptions,
    callback: (error: Error | null, address: any, family?: number) => void
  ) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error, undefined);

      try {
        for (let { address } of addresses) assertAddress(address);
      } catch (err) {
        return callback(err as Error, undefined);
      }

      if (options?.all) return callback(null, addresses);

      let [first] = addresses;
      if (!first) return callback(new Error(`No address found for ${hostname}`), undefined);

      callback(null, first.address, first.family);
    });
  };

let getDefaultPort = (protocol: string) => (protocol === 'https:' ? 443 : 80);
let unbracket = (host: unknown) => String(host ?? '').replace(/^\[|\]$/g, '');

export let ssrfFilter = (protocol: 'http:' | 'https:', egressPolicy?: EgressPolicy | null) => {
  let agent = protocol === 'https:' ? new https.Agent() : new http.Agent();
  if (unsafeSsrfBypass && !egressPolicy) return agent;

  let createConnection = (agent as any).createConnection;

  (agent as any).createConnection = function (options: any, callback: any): any {
    let port = Number(options.port) || getDefaultPort(protocol);
    let assertAddress = (address: string) =>
      assertAddressAllowed({ address, port, egressPolicy });

    let host = unbracket(options.host);
    if (isIP(host)) assertAddress(host);

    return createConnection.call(
      this,
      { ...options, lookup: createGuardedLookup(assertAddress) },
      callback
    );
  };

  return agent;
};

// Bun < 1.4 never calls Agent#createConnection, and its per-request lookup breaks TLS hostname
// verification, so connect-time enforcement is impossible there.
export let runtimeHonorsAgentHooks = (bunVersion = process.versions.bun) => {
  if (!bunVersion) return true;

  let [major = 0, minor = 0] = bunVersion.split('.').map(Number);
  return major > 1 || (major == 1 && minor >= 4);
};

let guardTarget = (
  target: { protocol?: string; hostname?: string; host?: string; port?: unknown },
  egressPolicy?: EgressPolicy | null
) => {
  let host = unbracket(target.hostname ?? target.host);
  if (!isIP(host)) return;

  assertAddressAllowed({
    address: host,
    port: Number(target.port) || getDefaultPort(target.protocol ?? ''),
    egressPolicy
  });
};

export let getAxiosSsrfFilter = (url: string, egressPolicy?: EgressPolicy | null) => {
  let agents = {
    httpAgent: ssrfFilter('http:', egressPolicy),
    httpsAgent: ssrfFilter('https:', egressPolicy)
  };
  if (unsafeSsrfBypass && !egressPolicy) return agents;

  if (egressPolicy && !runtimeHonorsAgentHooks()) {
    throw new Error('Enforcing an egress policy requires Bun 1.4 or newer');
  }

  guardTarget(new URL(url), egressPolicy);

  return {
    ...agents,
    beforeRedirect: (options: {
      protocol?: string;
      hostname?: string;
      host?: string;
      port?: unknown;
    }) => guardTarget(options, egressPolicy)
  };
};
