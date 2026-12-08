/**
 * @fileoverview Central URL safety policy shared by HTML generation and
 * link-preview fetching. Exported HTML must never turn note content into an
 * executable link, and automatic preview fetches must never contact
 * loopback, link-local, or private-network destinations.
 */

/** Schemes allowed in generated links. Relative references have no scheme. */
const SAFE_LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);

/** Raster image types allowed as data: URIs in generated <img> markup. */
const SAFE_IMAGE_DATA = /^data:image\/(?:png|jpe?g|gif|webp|avif)(?:[;,]|$)/i;

/** Code point for a numeric entity, or null when out of range (malformed). */
function entityCodePoint(codePoint: number): string | null {
  return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : null;
}

/**
 * Decodes the HTML entities that can hide a URL scheme from a checker.
 * Returns null when a numeric entity is out of range: malformed input
 * fails closed instead of throwing or being reinterpreted.
 */
function decodeEntitiesForCheck(value: string): string | null {
  let malformed = false;
  const decoded = value
    .replace(/&#x([0-9a-f]+);?/gi, (_whole, hex: string) => {
      const point = entityCodePoint(Number.parseInt(hex, 16));
      if (point === null) malformed = true;
      return point ?? '';
    })
    .replace(/&#(\d+);?/g, (_whole, digits: string) => {
      const point = entityCodePoint(Number(digits));
      if (point === null) malformed = true;
      return point ?? '';
    })
    .replace(/&(colon|tab|newline);/gi, (_whole, name: string) =>
      name.toLocaleLowerCase() === 'colon' ? ':' : '',
    )
    .replace(/&amp;/gi, '&');
  return malformed ? null : decoded;
}

/**
 * Normalizes a URL only for scheme inspection: browsers strip leading C0
 * controls/space and remove tab/CR/LF anywhere in a URL, so a checker must
 * apply the same removals before looking for a scheme.
 */
function stripLeadingControls(value: string): string {
  // eslint-disable-next-line no-control-regex -- mirrors browser URL preprocessing, which strips leading C0 controls
  return value.replace(/^[\u0000-\u0020]+/, '');
}

function schemeOf(rawUrl: string): string | null {
  const decoded = decodeEntitiesForCheck(rawUrl);
  if (decoded === null) return 'invalid';
  const value = stripLeadingControls(decoded.replace(/[\t\r\n]/g, ''));
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(value);
  return match ? match[1].toLocaleLowerCase() : null;
}

/**
 * True for references with no scheme (relative paths, fragments, queries).
 * Protocol-relative references (`//host`, `\\host`, `/\host`) are NOT
 * relative for this policy: browsers resolve them against the page scheme
 * to a network destination, so they must pass the scheme allowlist instead
 * (they have no scheme, so they are rejected outright).
 */
function isRelative(rawUrl: string): boolean {
  const decoded = decodeEntitiesForCheck(rawUrl);
  if (decoded === null) return false;
  const trimmed = stripLeadingControls(decoded.replace(/[\t\r\n]/g, ''));
  if (/^(?:[/\\]{2})/.test(trimmed)) return false;
  if (trimmed.startsWith('\\')) return false;
  return schemeOf(trimmed) === null;
}

/** True when a URL is safe to emit as an anchor href in generated HTML. */
export function isSafeLinkUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (isRelative(rawUrl)) return true;
  const scheme = schemeOf(rawUrl);
  return scheme !== null && SAFE_LINK_SCHEMES.has(scheme);
}

/** True when a URL is safe to emit as an image src in generated HTML. */
export function isSafeImageUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  const decoded = decodeEntitiesForCheck(rawUrl);
  if (decoded === null) return false;
  const cleaned = decoded.replace(/[\t\r\n]/g, '').trim();
  if (SAFE_IMAGE_DATA.test(cleaned)) return true;
  if (isRelative(cleaned)) return true;
  const scheme = schemeOf(cleaned);
  return scheme === 'http' || scheme === 'https';
}

/** Hostname suffixes that never name a public Internet destination. */
const NON_PUBLIC_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.intranet',
  '.lan',
  '.home',
  '.corp',
  '.private',
];

/** Parses a canonical dotted-quad IPv4 host, or returns null. */
function parseIpv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/**
 * IANA IPv4 special-purpose ranges that are not globally reachable
 * (registry snapshot: longest-prefix classification, with the globally
 * reachable /32 exceptions below taking precedence).
 */
const NON_GLOBAL_IPV4: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network" / software
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT shared address space
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (includes cloud metadata)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF special registry (except the two /32s below)
  ['192.0.2.0', 24], // TEST-NET-1 documentation
  ['192.88.99.0', 24], // deprecated 6to4 relay anycast (incl. .2)
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2 documentation
  ['203.0.113.0', 24], // TEST-NET-3 documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved (incl. limited broadcast)
];

/** Globally reachable exceptions inside otherwise blocked IPv4 ranges. */
const GLOBAL_IPV4_EXCEPTIONS = new Set(['192.0.0.9', '192.0.0.10']);

/** True when a dotted-quad address is not a public unicast destination. */
function isNonPublicIpv4(octets: number[]): boolean {
  if (GLOBAL_IPV4_EXCEPTIONS.has(octets.join('.'))) return false;
  const value = octets.reduce((acc, octet) => acc * 256 + octet, 0);
  return NON_GLOBAL_IPV4.some(([base, bits]) => {
    const baseOctets = parseIpv4(base) ?? [0, 0, 0, 0];
    const baseValue = baseOctets.reduce((acc, octet) => acc * 256 + octet, 0);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (baseValue & mask);
  });
}

/** Expands an IPv6 host to eight hextets, or returns null when malformed. */
function expandIpv6(host: string): number[] | null {
  let clean = host.replace(/^\[|\]$/g, '').toLocaleLowerCase();
  if (clean.includes('%')) return null; // zone ids are local-interface syntax
  // An embedded dotted-quad tail counts as the final two hextets (the URL
  // parser canonicalizes ::ffff:127.0.0.1 to ::ffff:7f00:1, but text input
  // may still carry the dotted form).
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(clean);
  if (dotted) {
    const octets = parseIpv4(dotted[1]);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    clean = `${clean.slice(0, dotted.index)}${hi}:${lo}`;
  }
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const groups = side.split(':').map((part) => Number.parseInt(part, 16));
    return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
      ? groups
      : null;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const zeros: number[] = Array.from({ length: Math.max(0, missing) }, () => 0);
  return [...left, ...zeros, ...right];
}

interface Ipv6Prefix {
  base: number[];
  bits: number;
}

function ipv6Prefix(base: string, bits: number): Ipv6Prefix {
  return { base: expandIpv6(base) ?? [0, 0, 0, 0, 0, 0, 0, 0], bits };
}

function ipv6MatchesPrefix(hextets: number[], prefix: Ipv6Prefix): boolean {
  const fullGroups = Math.floor(prefix.bits / 16);
  for (let i = 0; i < fullGroups; i += 1) {
    if (hextets[i] !== prefix.base[i]) return false;
  }
  const remainderBits = prefix.bits % 16;
  if (remainderBits > 0) {
    const mask = (0xffff << (16 - remainderBits)) & 0xffff;
    if ((hextets[fullGroups] & mask) !== (prefix.base[fullGroups] & mask)) return false;
  }
  return true;
}

/**
 * Globally reachable exceptions inside the blocked 2001::/23 aggregate
 * (IANA more-specific allocations take precedence over the aggregate).
 */
const GLOBAL_IPV6_EXCEPTIONS: Ipv6Prefix[] = [
  ipv6Prefix('2001:1::1', 128),
  ipv6Prefix('2001:1::2', 128),
  ipv6Prefix('2001:3::', 32),
  ipv6Prefix('2001:4:112::', 48),
];

/**
 * IANA IPv6 special-purpose ranges that are not globally reachable.
 * The 2001::/23 aggregate covers Teredo, benchmarking, ORCHID(/v2), and
 * the remaining unallocated space; explicit entries document the rest.
 */
const NON_GLOBAL_IPV6: Ipv6Prefix[] = [
  ipv6Prefix('::', 128), // unspecified
  ipv6Prefix('::1', 128), // loopback
  ipv6Prefix('64:ff9b::', 96), // NAT64 well-known (embeds an IPv4 destination)
  ipv6Prefix('64:ff9b:1::', 48), // NAT64 local-use
  ipv6Prefix('100::', 64), // discard-only
  ipv6Prefix('2001::', 23), // IETF protocol assignments aggregate (see exceptions)
  ipv6Prefix('2001:db8::', 32), // documentation
  ipv6Prefix('3fff::', 20), // documentation
  ipv6Prefix('5f00::', 16), // SRv6 special-purpose
  ipv6Prefix('fc00::', 7), // unique-local
  ipv6Prefix('fe80::', 10), // link-local
  ipv6Prefix('ff00::', 8), // multicast
];

/** True when an IPv6 host is in a non-globally-reachable special-purpose range. */
function isNonPublicIpv6(host: string): boolean {
  const hextets = expandIpv6(host);
  if (!hextets) return true;
  // IPv4-mapped ::ffff:a.b.c.d — judge the embedded IPv4 address.
  if (hextets.slice(0, 5).every((group) => group === 0) && hextets[5] === 0xffff) {
    return isNonPublicIpv4([
      hextets[6] >> 8,
      hextets[6] & 0xff,
      hextets[7] >> 8,
      hextets[7] & 0xff,
    ]);
  }
  // 6to4 2002:<ipv4>:: embeds an IPv4 destination in hextets 1–2.
  if (hextets[0] === 0x2002) {
    return isNonPublicIpv4([
      hextets[1] >> 8,
      hextets[1] & 0xff,
      hextets[2] >> 8,
      hextets[2] & 0xff,
    ]);
  }
  if (GLOBAL_IPV6_EXCEPTIONS.some((prefix) => ipv6MatchesPrefix(hextets, prefix))) return false;
  return NON_GLOBAL_IPV6.some((prefix) => ipv6MatchesPrefix(hextets, prefix));
}

/**
 * True when automatically fetching this URL cannot reach a non-public
 * destination: http(s) only, no embedded credentials, a parseable public
 * hostname, and no loopback/private/link-local/reserved address. Hostnames
 * ending in local-network suffixes are rejected as well. Note the initial
 * URL is checked; a public server can still redirect elsewhere, and a
 * public hostname can still resolve (DNS) to a private address — neither is
 * exposed for re-validation by the platform fetcher.
 */
export function isPublicFetchUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLocaleLowerCase()
    .replace(/\.$/, '');
  if (!host || host === 'localhost') return false;
  // Unqualified (dotless) hostnames resolve through local search domains.
  if (!host.includes('.') && !host.includes(':')) return false;
  if (host === 'home.arpa' || host.endsWith('.home.arpa')) return false;
  if (NON_PUBLIC_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  if (host.includes(':')) return !isNonPublicIpv6(host);
  const octets = parseIpv4(host);
  if (octets) return !isNonPublicIpv4(octets);
  return true;
}
