import { lookup } from 'node:dns/promises';
import net from 'node:net';

// Any URL that the server fetches on a client's behalf goes through here.
// Without it, `http://192.168.1.1/` turns the app into a port scanner and
// `http://169.254.169.254/` reaches cloud metadata.
export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedUrlError';
  }
}

const MAX_REDIRECTS = 3;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // RFC 1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local incl. 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 protocol assignments
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7);
    return net.isIPv4(mapped) ? isPrivateIpv4(mapped) : true;
  }
  if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 link-local
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7 unique local
  if (lower.startsWith('ff')) return true; // multicast
  if (lower.startsWith('64:ff9b')) return true; // NAT64 can embed a private v4
  return false;
}

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateIpv4(ip);
  if (net.isIPv6(ip)) return isPrivateIpv6(ip);
  return true;
}

function isBlockedHostname(host: string): boolean {
  return (
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.lan')
  );
}

// Resolve and vet a URL. Numeric/hex/octal IP forms are normalized by the URL
// parser, so checking the hostname plus every resolved address covers them.
export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedUrlError('url is not valid');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedUrlError('only http(s) urls are allowed');
  }
  if (url.username || url.password) {
    throw new BlockedUrlError('urls with credentials are not allowed');
  }

  const host = url.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (!host) throw new BlockedUrlError('url has no host');
  if (isBlockedHostname(host)) throw new BlockedUrlError('url host is not allowed');

  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw new BlockedUrlError('url points to a private address');
    return url;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new BlockedUrlError('url host could not be resolved');
  }
  if (!addresses.length) throw new BlockedUrlError('url host could not be resolved');
  for (const addr of addresses) {
    if (isPrivateAddress(addr.address)) throw new BlockedUrlError('url points to a private address');
  }
  return url;
}

// Redirects are followed by hand so every hop is re-vetted; a public host that
// 302s to 10.0.0.1 must be refused, not fetched.
export async function fetchPublic(rawUrl: string, init: RequestInit = {}): Promise<Response> {
  let current = await assertPublicUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(current, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return res;
      await res.body?.cancel().catch(() => {});
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new BlockedUrlError('redirect target is not valid');
      }
      current = await assertPublicUrl(next.toString());
      continue;
    }
    return res;
  }
  throw new BlockedUrlError('too many redirects');
}
