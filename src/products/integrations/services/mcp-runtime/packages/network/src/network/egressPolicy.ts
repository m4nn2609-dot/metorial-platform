import type {} from '@mtsrc/mcp-runtime-db';
import { ServiceError, badRequestError, isServiceError } from '@lowerdeck/error';
import { egressGatewayRefusalFromHeaders } from '@metorial-platform-systems/runtime-egress-grants';
import { isValidCIDR, parse, parseCIDR } from 'ipaddr.js';
import { lookup } from 'node:dns/promises';
import { isGatewayEgress } from '../egress/mode';

export type RuntimeNetworkRule = {
  action: 'allow';
  destination: string;
  portRangeStart?: number;
  portRangeEnd?: number;
};

let fullPortRange = { from: 1, to: 65535 };
export let EGRESS_POLICY_BLOCKED_CODE = 'egress_policy_blocked';
export let EGRESS_POLICY_BLOCKED_MESSAGE =
  'Metorial Magic Network: Remote URL is not allowed by the connection egress policy';

export { EGRESS_GATEWAY_ERROR_HEADER } from '@metorial-platform-systems/runtime-egress-grants';

let isGatewayDenialResponse = (error: unknown) => {
  let headers = (error as { response?: { headers?: Record<string, unknown> } } | null)
    ?.response?.headers;
  return !!headers && egressGatewayRefusalFromHeaders(headers) == 'denied';
};

export let isEgressPolicyError = (error: unknown) =>
  (isServiceError(error) && error.data.code === EGRESS_POLICY_BLOCKED_CODE) ||
  isGatewayDenialResponse(error);

export let getEgressPolicyErrorMessage = (error: unknown) =>
  isServiceError(error) && error.data.code === EGRESS_POLICY_BLOCKED_CODE
    ? error.data.message
    : EGRESS_POLICY_BLOCKED_MESSAGE;

export let getPortForUrl = (url: URL) => {
  if (url.port) return Number(url.port);
  if (url.protocol === 'https:') return 443;
  if (url.protocol === 'http:') return 80;
  return null;
};

let isPortAllowed = (
  entry: McpRuntimePrismaJson.CompiledNetworkAllowEntry,
  port: number | null
) => {
  if (port === null) return false;

  let portRange = entry.portRange ?? fullPortRange;
  return port >= portRange.from && port <= portRange.to;
};

let isAddressAllowed = (address: string, cidr: string) => {
  if (!isValidCIDR(cidr)) return false;

  try {
    let parsedAddress = parse(address);
    let [range, prefix] = parseCIDR(cidr);

    if (parsedAddress.kind() !== range.kind()) return false;

    return parsedAddress.match(range, prefix);
  } catch {
    return false;
  }
};

export let egressPolicyToRuntimeNetworkRules = (
  egressPolicy: McpRuntimePrismaJson.CompiledEgressNetworkAllowList
): RuntimeNetworkRule[] =>
  egressPolicy.entries.map(entry => ({
    action: 'allow',
    destination: entry.cidr,
    portRangeStart: entry.portRange?.from,
    portRangeEnd:
      entry.portRange && entry.portRange.from !== entry.portRange.to
        ? entry.portRange.to
        : undefined
  }));

let isAddressAllowedByEgressPolicy = (d: {
  address: string;
  port: number | null;
  egressPolicy: McpRuntimePrismaJson.CompiledEgressNetworkAllowList;
}) =>
  d.egressPolicy.entries.some(
    entry => isPortAllowed(entry, d.port) && isAddressAllowed(d.address, entry.cidr)
  );

export let assertAddressAllowedByEgressPolicy = (d: {
  address: string;
  port: number | null;
  egressPolicy?: McpRuntimePrismaJson.CompiledEgressNetworkAllowList | null;
}) => {
  if (!d.egressPolicy) return;
  if (isAddressAllowedByEgressPolicy({ ...d, egressPolicy: d.egressPolicy })) return;

  throw new ServiceError(
    badRequestError({
      code: EGRESS_POLICY_BLOCKED_CODE,
      message: EGRESS_POLICY_BLOCKED_MESSAGE
    })
  );
};

export let assertUrlAllowedByEgressPolicy = async (d: {
  url: string;
  egressPolicy?: McpRuntimePrismaJson.CompiledEgressNetworkAllowList | null;
}) => {
  if (!d.egressPolicy) return;
  if (isGatewayEgress()) return;

  let url = new URL(d.url);
  let port = getPortForUrl(url);
  let addresses = await lookup(url.hostname, { all: true });

  for (let { address } of addresses) {
    assertAddressAllowedByEgressPolicy({ address, port, egressPolicy: d.egressPolicy });
  }
};
