/**
 * SSRF-hardened outbound HTTP for user-supplied URLs.
 *
 * Defences:
 *  1. Every hostname is resolved and *every* resolved address is checked against
 *     private / loopback / link-local / metadata / reserved ranges at connect
 *     time (inside the socket lookup), so the address that is validated is the
 *     address that is dialled. This closes DNS-rebinding TOCTOU gaps.
 *  2. IP-literal hosts (which skip DNS lookup) are checked up front.
 *  3. Redirects are followed manually; each hop is re-validated.
 *  4. Response bodies are read with a hard byte cap.
 */
import dns from 'node:dns';
import net from 'node:net';
import { Agent, fetch as undiciFetch, type Response, type RequestInit } from 'undici';
import { isSafePublicUrl } from '../src/utils/linkImporter.ts';

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

const blockedV4 = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (incl. cloud metadata 169.254.169.254)
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
] as const) {
  blockedV4.addSubnet(addr, prefix, 'ipv4');
}

const blockedV6 = new net.BlockList();
for (const [addr, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64 (can embed internal IPv4)
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard-only
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (can embed internal IPv4)
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
] as const) {
  blockedV6.addSubnet(addr, prefix, 'ipv6');
}

/** Extracts the embedded IPv4 address from an IPv4-mapped/compatible IPv6 address. */
function embeddedIpv4(ipv6: string): string | null {
  const lower = ipv6.toLowerCase();
  // ::ffff:x (mapped), 0:0:0:0:0:ffff:x (expanded mapped), ::x (deprecated compatible)
  const m =
    lower.match(/^::ffff:(.+)$/) ||
    lower.match(/^(?:0{1,4}:){5}ffff:(.+)$/) ||
    lower.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
  const tail = m?.[1];
  if (!tail) return null;
  if (net.isIP(tail) === 4) return tail;
  const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return null;
}

/** True when the address must never be dialled for a user-supplied URL. */
export function isPrivateAddress(rawAddress: string): boolean {
  const address = rawAddress.replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(address);
  if (family === 4) return blockedV4.check(address, 'ipv4');
  if (family === 6) {
    const mapped = embeddedIpv4(address);
    if (mapped && net.isIP(mapped) === 4) return blockedV4.check(mapped, 'ipv4');
    return blockedV6.check(address, 'ipv6');
  }
  // Not an IP at all: refuse rather than guess.
  return true;
}

type LookupAddress = { address: string; family: number };
export type Resolver = (hostname: string) => Promise<LookupAddress[]>;

const systemResolver: Resolver = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

export interface SafeFetchOptions {
  /** Max redirects to follow (each hop re-validated). Default 5. */
  maxRedirects?: number;
  /** Override DNS resolution (tests). */
  resolver?: Resolver;
  /** Override the address policy (tests only). */
  isAddressBlocked?: (address: string) => boolean;
}

function createGuardedAgent(resolver: Resolver, isBlocked: (address: string) => boolean): Agent {
  const lookup = (
    hostname: string,
    options: { all?: boolean } | number | undefined,
    callback: (...args: unknown[]) => void
  ) => {
    resolver(hostname)
      .then((addresses) => {
        if (addresses.length === 0) {
          callback(new UnsafeUrlError(`No addresses resolved for ${hostname}`));
          return;
        }
        const blocked = addresses.find((a) => isBlocked(a.address));
        if (blocked) {
          callback(new UnsafeUrlError(`Refusing to connect to restricted address for ${hostname}`));
          return;
        }
        if (typeof options === 'object' && options?.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      })
      .catch((err) => callback(err));
  };
  return new Agent({
    connect: { lookup: lookup as unknown as net.LookupFunction },
    connections: 64,
    keepAliveTimeout: 10_000,
  });
}

const defaultAgent = createGuardedAgent(systemResolver, isPrivateAddress);

function assertUrlAllowed(rawUrl: string, isBlocked: (address: string) => boolean): URL {
  if (!isSafePublicUrl(rawUrl)) {
    throw new UnsafeUrlError('URL targets a restricted or non-public host.');
  }
  const url = new URL(rawUrl);
  if (url.username || url.password) {
    throw new UnsafeUrlError('URLs with embedded credentials are not allowed.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // IP literals bypass the DNS lookup hook, so they must be checked here.
  if (net.isIP(host) && isBlocked(host)) {
    throw new UnsafeUrlError('URL targets a restricted address.');
  }
  return url;
}

/**
 * fetch() for untrusted, user-supplied URLs. Follows redirects manually and
 * validates every hop and every resolved IP address.
 */
export async function safeFetch(
  rawUrl: string,
  init: Omit<RequestInit, 'redirect' | 'dispatcher'> = {},
  options: SafeFetchOptions = {}
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? 5;
  const isBlocked = options.isAddressBlocked ?? isPrivateAddress;
  const dispatcher =
    options.resolver || options.isAddressBlocked
      ? createGuardedAgent(options.resolver ?? systemResolver, isBlocked)
      : defaultAgent;

  let current = assertUrlAllowed(rawUrl, isBlocked);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await undiciFetch(current, { ...init, redirect: 'manual', dispatcher });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => undefined);
      current = assertUrlAllowed(new URL(location, current).toString(), isBlocked);
      continue;
    }
    return res;
  }
  throw new UnsafeUrlError(`Too many redirects (>${maxRedirects}).`);
}

/** Reads a response body as text, aborting once maxBytes is exceeded. */
export async function readTextCapped(
  res: {
    body: {
      getReader(): {
        read(): Promise<{ done: boolean; value?: Uint8Array }>;
        cancel(): Promise<void>;
      };
    } | null;
  },
  maxBytes = 2 * 1024 * 1024
): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let out = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done || !value) break;
    received += value.byteLength;
    if (received > maxBytes) {
      out += decoder.decode(value.subarray(0, value.byteLength - (received - maxBytes)), { stream: false });
      await reader.cancel().catch(() => undefined);
      return out;
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}
