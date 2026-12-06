// Source: https://github.com/y-mehta/ssrf-req-filter/blob/master/lib/index.js

import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

export let checkIp = (ip: string) => {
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

let assertIpAllowed = (address: string) => {
  if (!checkIp(address)) throw new Error(`Call to ${address} is blocked.`);
};

let unbracket = (host: unknown) => String(host ?? '').replace(/^\[|\]$/g, '');

// Every resolved address is checked and the socket connects to one of exactly those addresses,
// so DNS cannot answer differently between the check and the connection (rebinding).
let guardedLookup = (
  hostname: string,
  options: LookupOptions,
  callback: (error: Error | null, address: any, family?: number) => void
) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, undefined);

    try {
      for (let { address } of addresses) assertIpAllowed(address);
    } catch (err) {
      return callback(err as Error, undefined);
    }

    if (options?.all) return callback(null, addresses);

    let [first] = addresses;
    if (!first) return callback(new Error(`No address found for ${hostname}`), undefined);

    callback(null, first.address, first.family);
  });
};

export let ssrfFilter = (protocol: 'http:' | 'https:') => {
  let agent = protocol === 'https:' ? new https.Agent() : new http.Agent();
  let createConnection = (agent as any).createConnection;

  (agent as any).createConnection = function (options: any, callback: any): any {
    let host = unbracket(options.host);
    if (isIP(host)) assertIpAllowed(host);

    return createConnection.call(this, { ...options, lookup: guardedLookup }, callback);
  };

  return agent;
};

// Bun < 1.4 never calls Agent#createConnection, so connect-time checks are impossible there.
export let runtimeHonorsAgentHooks = (bunVersion = process.versions.bun) => {
  if (!bunVersion) return true;

  let [major = 0, minor = 0] = bunVersion.split('.').map(Number);
  return major > 1 || (major == 1 && minor >= 4);
};

let guardTarget = (target: { hostname?: string; host?: string }) => {
  let host = unbracket(target.hostname ?? target.host);
  if (isIP(host)) assertIpAllowed(host);
};

export let getAxiosSsrfFilter = (url: string) => {
  if (!runtimeHonorsAgentHooks()) {
    throw new Error('Sending webhooks requires Bun 1.4 or newer');
  }

  guardTarget(new URL(url));

  return {
    httpAgent: ssrfFilter('http:'),
    httpsAgent: ssrfFilter('https:'),
    beforeRedirect: (options: { hostname?: string; host?: string }) => guardTarget(options)
  };
};
