import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { fixedTransportErrorText } from '../common/error-category';

const NOT_PUBLIC = 'one-click URL host is not public';
/** Tags the dial-time pin refusal so the POST catch keeps its fixed text. */
const NOT_PUBLIC_CODE = 'ERR_ONE_CLICK_NOT_PUBLIC';

/**
 * A List-Unsubscribe URL is attacker-controlled input (anyone who can e-mail the
 * mailbox chooses it), and the one-click POST leaves from inside our network. Refuse
 * every destination that is not a public unicast address. This is the twin of
 * cleaner-engine/cleanup/unsubscribe.py is_public_address: the same range table,
 * matched on parsed address bytes (node:net BlockList), never on the text form.
 * Both lanes read test-fixtures/one-click-address-parity.json and must give the
 * verdict recorded there; a range added here is added there and in the twin.
 * WHATWG URL rewrites [::ffff:127.0.0.1] to ::ffff:7f00:1, so a text match on the
 * dotted form misses it.
 */
const BLOCKED_V4: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT / tailnet
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast (deprecated)
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmark
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 3], // multicast + reserved + broadcast
];
const BLOCKED_V6: ReadonlyArray<[string, number]> = [
  ['::', 96], // IPv4-compatible (deprecated), includes :: and ::1
  ['::ffff:0:0:0', 96], // SIIT IPv4-translated: embeds any IPv4
  ['64:ff9b:1::', 48], // local-use NAT64 (RFC 8215): refused whole, never decoded
  ['100::', 64], // discard-only
  // IETF protocol assignments, refused whole: Teredo 2001::/32 (tunnels to an
  // embedded IPv4), benchmarking 2001:2::/48, ORCHID 2001:10::/28 and the rest.
  ['2001::', 23],
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation (RFC 9637)
  ['5f00::', 16], // SRv6 SIDs (RFC 9602): not globally reachable
  ['fc00::', 7], // unique-local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

const blockedV4 = new BlockList();
for (const [net, prefix] of BLOCKED_V4) blockedV4.addSubnet(net, prefix, 'ipv4');
const blockedV6 = new BlockList();
for (const [net, prefix] of BLOCKED_V6) blockedV6.addSubnet(net, prefix, 'ipv6');

/** The 8 hextets of a textual IPv6 address that isIP() already accepted. */
function ipv6Hextets(ip: string): number[] {
  let text = ip;
  const dotted = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [o1, o2, o3, o4] = dotted.slice(1).map(Number);
    const hi = ((o1 << 8) | o2).toString(16);
    const lo = ((o3 << 8) | o4).toString(16);
    text = `${text.slice(0, dotted.index)}${hi}:${lo}`;
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(Math.max(fill, 0)).fill('0'), ...right].map((h) =>
    parseInt(h, 16),
  );
}

function embeddedV4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

export function isPublicAddress(ip: string): boolean {
  if (typeof ip !== 'string') return false;
  const bare = ip.split('%', 1)[0]; // a zone id never makes an address public
  const family = isIP(bare);
  if (family === 4) return !blockedV4.check(bare, 'ipv4');
  if (family !== 6) return false;
  const h = ipv6Hextets(bare);
  if (h.length !== 8 || h.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffff)) return false;
  const zeroTo = (n: number) => h.slice(0, n).every((x) => x === 0);
  // ::ffff:0:0/96 IPv4-mapped (any spelling, incl. the hex form): the kernel
  // dials the embedded IPv4, so that address decides.
  if (zeroTo(5) && h[5] === 0xffff) return isPublicAddress(embeddedV4(h[6], h[7]));
  // 64:ff9b::/96 NAT64: the gateway dials the embedded IPv4.
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) {
    return isPublicAddress(embeddedV4(h[6], h[7]));
  }
  // 2002::/16 6to4 tunnels to its embedded IPv4: never public when that is not.
  if (h[0] === 0x2002 && !isPublicAddress(embeddedV4(h[1], h[2]))) return false;
  return !blockedV6.check(bare, 'ipv6');
}

/**
 * A dns.lookup replacement that answers ONLY the address the guard already
 * checked. The socket dials that address, so there is no second resolution a
 * rebinding DNS server could answer differently (TOCTOU). The request keeps the
 * hostname, so Host, TLS SNI and certificate validation are unchanged.
 */
export function pinnedLookup(address: string, family: number) {
  return (
    _hostname: string,
    options: unknown,
    callback?: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ): void => {
    const cb = typeof options === 'function' ? (options as NonNullable<typeof callback>) : callback;
    if (!cb) return;
    // Defence in depth: the pinned address is re-checked at dial time.
    if (!isPublicAddress(address)) {
      cb(Object.assign(new Error(NOT_PUBLIC), { code: NOT_PUBLIC_CODE }), '', 0);
      return;
    }
    const all =
      typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    if (all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
}

export interface NativeUnsubscribeHttpResult {
  accepted: boolean;
  status: number | null;
  detail: string;
}

/** Injectable boundary for RFC 8058 POSTs; tests replace this with a fake. */
export abstract class NativeUnsubscribeHttpPort {
  abstract postOneClick(url: string): Promise<NativeUnsubscribeHttpResult>;
}

@Injectable()
export class NativeUnsubscribeHttpClient extends NativeUnsubscribeHttpPort {
  constructor(private readonly config: ConfigService) {
    super();
  }

  private get timeoutMs(): number {
    const raw = this.config.get<string>('NATIVE_UNSUBSCRIBE_TIMEOUT_MS');
    const parsed = raw ? Number(raw) : NaN;
    if (!Number.isFinite(parsed) || parsed <= 0) return 15_000;
    return Math.min(parsed, 15_000);
  }

  /** Resolution seam: tests override it; production uses the system resolver. */
  protected lookupHost(host: string): Promise<Array<{ address: string; family: number }>> {
    return lookup(host, { all: true });
  }

  async postOneClick(url: string): Promise<NativeUnsubscribeHttpResult> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { accepted: false, status: null, detail: 'one-click URL is invalid' };
    }
    if (parsed.protocol !== 'https:') {
      return { accepted: false, status: null, detail: 'one-click URL is not HTTPS' };
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!host || host.toLowerCase() === 'localhost' || host.endsWith('.localhost')) {
      return { accepted: false, status: null, detail: 'one-click URL host is not public' };
    }
    let pinned: { address: string; family: number };
    try {
      // Resolved exactly ONCE, here. The connection below dials this address.
      const addresses = isIP(host)
        ? [{ address: host, family: isIP(host) }]
        : await this.lookupHost(host);
      if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) {
        return { accepted: false, status: null, detail: 'one-click URL host is not public' };
      }
      const address = addresses[0].address.split('%', 1)[0];
      pinned = { address, family: isIP(address) };
    } catch (error) {
      // Fixed category text: a resolver error names the (attacker-chosen) host
      // and its lookup internals; keep that out of the stored item detail.
      return {
        accepted: false,
        status: null,
        detail: 'one-click URL host did not resolve',
      };
    }

    try {
      const status = await this.pinnedPost(parsed, pinned);
      // A 3xx is never followed (same as cleaner-engine/cleanup/unsubscribe.py):
      // the Location target was not checked.
      const accepted = status >= 200 && status < 400;
      return {
        accepted,
        status,
        detail: accepted
          ? `one-click POST accepted (HTTP ${status})`
          : `one-click POST rejected (HTTP ${status})`,
      };
    } catch (error) {
      // Fixed text only: a socket error names the host (DNS) or the internal
      // IP:port; the pin's own refusal is already fixed text.
      return {
        accepted: false,
        status: null,
        detail:
          (error as NodeJS.ErrnoException)?.code === NOT_PUBLIC_CODE
            ? NOT_PUBLIC
            : fixedTransportErrorText(error, 'one-click POST failed'),
      };
    }
  }

  /**
   * POST over a connection to the already-checked address. node:https follows no
   * redirect, uses no proxy env and (agent: false) reuses no pooled socket. The
   * hostname stays the request host, so SNI and certificate validation are on
   * the name, never on the IP.
   */
  protected pinnedPost(url: URL, pinned: { address: string; family: number }): Promise<number> {
    const body = 'List-Unsubscribe=One-Click';
    const literal = isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0;
    return new Promise<number>((resolve, reject) => {
      const req = httpsRequest(
        {
          protocol: 'https:',
          // A literal host is dialled as checked; a name goes through the pin.
          host: literal ? pinned.address : url.hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          agent: false,
          lookup: pinnedLookup(pinned.address, pinned.family) as never,
          rejectUnauthorized: true,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(body),
            'User-Agent': 'Email-Ops-Cleaner/0.2 (RFC8058 one-click)',
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          res.destroy(); // the body is never read
          clearTimeout(timer);
          resolve(status);
        },
      );
      const timer = setTimeout(() => req.destroy(new Error('timed out')), this.timeoutMs);
      req.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      req.end(body);
    });
  }
}
