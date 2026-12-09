import { BadRequestException } from "@nestjs/common";
import { isIP } from "node:net";

/**
 * Webhook targets must be https and must not point at the platform's own
 * network. Plain http and loopback hosts are accepted only outside production,
 * so local CRM instances can be used for testing.
 */
export function validateWebhookUrl(value: string, production = process.env.NODE_ENV === "production") {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new BadRequestException("Webhook URL is not a valid URL.");
  }
  if (url.username || url.password) {
    throw new BadRequestException("Webhook URL must not contain credentials.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && !production)) {
    throw new BadRequestException("Webhook URL must use https.");
  }
  if (production && isPrivateHost(url.hostname)) {
    throw new BadRequestException("Webhook URL must be a public address.");
  }
  return url.toString();
}

function isPrivateIpv4(a: number, b: number, c: number) {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Expands an IPv6 literal into eight 16-bit groups, or null when it is not valid. */
function ipv6Groups(host: string): number[] | null {
  let text = host;
  const dotted = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [, a, b, c, d] = dotted.map(Number);
    text = `${text.slice(0, text.length - dotted[0].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const groups = parts.map((part) => parseInt(part, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

export function isPrivateHost(hostname: string): boolean {
  let host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // A fully-qualified name ("localhost.") resolves exactly like the name without the dot.
  host = host.replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return true;
  }
  const family = isIP(host);
  if (family === 4) {
    const [a, b, c] = host.split(".").map(Number);
    return isPrivateIpv4(a, b, c);
  }
  if (family === 6) {
    const g = ipv6Groups(host);
    if (!g) return true;
    if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g[7] === 1)) return true;
    const embedded = (hi: number, lo: number) => isPrivateIpv4(hi >> 8, hi & 255, lo >> 8);
    // fc00::/7 unique local, fe80::/10 link local, ff00::/8 multicast
    if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) return true;
    // fec0::/10 (deprecated site-local)
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    // ::ffff:0:a.b.c.d (IPv4-translated, RFC 2765)
    if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return embedded(g[6], g[7]);
    // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible)
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return true;
    // 64:ff9b::/96 NAT64: embedded IPv4 in the last 32 bits
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return embedded(g[6], g[7]);
    // 64:ff9b:1::/48 local-use NAT64
    if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
    // 2002::/16 6to4: embedded IPv4 in bits 16-47
    if (g[0] === 0x2002) return embedded(g[1], g[2]);
    // 2001::/32 Teredo and 2001:db8::/32 documentation
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return true;
    return false;
  }
  return false;
}
