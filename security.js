/**
 * @module security
 * @description DNS-rebinding-safe SSRF outbound URL validator & `safeFetch` client plus
 * bounded-memory fixed-window HTTP/Edge rate limiter (`INV-LEGO-13`, `INV-LEGO-01`, `INV-LEGO-03`).
 */

import net from 'node:net';
import dns from 'node:dns';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { AsyncLocalStorage } from 'node:async_hooks';
import { okEnvelope, errorEnvelope } from './http.js';
import { edgeErrorResponse } from './edge.js';

let UndiciAgent = null;
let undiciFetch = null;
try {
    const undiciMod = await import('undici');
    UndiciAgent = undiciMod.Agent ?? null;
    undiciFetch = undiciMod.fetch ?? null;
} catch {
    UndiciAgent = null;
    undiciFetch = null;
}

const NATIVE_GLOBAL_FETCH = globalThis.fetch;

const CANONICAL_IPV4_RE =
    /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/;
const HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;
const PURE_DIGITS_RE = /^\d+$/;
const PURE_HEX_RE = /^0x[0-9a-f]+$/i;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
    'authorization',
    'cookie',
    'cookie2',
    'proxy-authorization',
]);
const BODY_SPECIFIC_HEADERS = new Set([
    'content-encoding',
    'content-language',
    'content-length',
    'content-location',
    'content-type',
    'transfer-encoding',
]);

/** @type {Map<string, any>} */
const CACHED_SSRF_AGENTS = new Map();

/**
 * Parse a strict canonical dotted-decimal IPv4 string into four `0..255` octets, or `null` if non-canonical.
 *
 * @param {string} candidate - Candidate IPv4 string
 * @returns {[number, number, number, number] | null}
 */
function parseCanonicalIpv4(candidate) {
    if (!CANONICAL_IPV4_RE.test(candidate)) return null;
    const parts = candidate.split('.');
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    const c = Number(parts[2]);
    const d = Number(parts[3]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return null;
    return [a, b, c, d];
}

/**
 * Expand a valid IPv6 string (already verified via `net.isIP(addr) === 6`) into 8 16-bit hextets.
 * Returns `null` on any malformed representation so callers fail closed.
 *
 * @param {string} ipv6 - Raw IPv6 address without brackets or `%zone`
 * @returns {number[] | null}
 */
function parseIpv6Hextets(ipv6) {
    let normalized = ipv6;
    if (normalized.includes('.')) {
        const lastColon = normalized.lastIndexOf(':');
        if (lastColon === -1) return null;
        const ipv4Octets = parseCanonicalIpv4(normalized.slice(lastColon + 1));
        if (!ipv4Octets) return null;
        const hiHex = ((ipv4Octets[0] << 8) | ipv4Octets[1]).toString(16);
        const loHex = ((ipv4Octets[2] << 8) | ipv4Octets[3]).toString(16);
        normalized = `${normalized.slice(0, lastColon + 1)}${hiHex}:${loHex}`;
    }

    const doubleColonParts = normalized.split('::');
    if (doubleColonParts.length > 2) return null;

    let groups;
    if (doubleColonParts.length === 2) {
        const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
        const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
        const missing = 8 - (left.length + right.length);
        if (missing < 1) return null;
        groups = [...left, ...new Array(missing).fill('0'), ...right];
    } else {
        groups = normalized.split(':');
        if (groups.length !== 8) return null;
    }

    if (groups.length !== 8) return null;
    const hextets = new Array(8);
    for (let i = 0; i < 8; i += 1) {
        const group = groups[i];
        if (!HEX_GROUP_RE.test(group)) return null;
        const parsed = Number.parseInt(group, 16);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) return null;
        hextets[i] = parsed;
    }
    return hextets;
}

/**
 * Fail-closed classifier for private, loopback, link-local, cloud metadata, CGNAT/Tailscale,
 * multicast, documentation, benchmarking, IPv4-mapped/compatible/6to4/Teredo/NAT64 IPv6, and
 * non-canonical IP literals (`INV-LEGO-13`).
 *
 * @param {string} [ipString=''] - Candidate IPv4 or IPv6 literal
 * @param {object} [options={}] - Policy overrides
 * @param {boolean} [options.allowPrivateLan=false] - Allow RFC1918 (`10/8`, `172.16/12`, `192.168/16`) and IPv6 ULA (`fc00::/7`)
 * @param {boolean} [options.allowTailscale=false] - Allow Tailscale CGNAT (`100.64.0.0/10`)
 * @returns {boolean} `true` if private, reserved, or malformed (blocked); `false` if globally routable/permitted
 */
export function isPrivateOrReservedIp(ipString = '', options = {}) {
    if (typeof ipString !== 'string') return true;
    const trimmed = ipString.trim();
    if (!trimmed || trimmed.includes('%')) return true;

    let clean = trimmed;
    if (clean.startsWith('[') || clean.endsWith(']')) {
        if (!clean.startsWith('[') || !clean.endsWith(']')) return true;
        clean = clean.slice(1, -1);
    }
    if (!clean || clean.includes('%')) return true;

    const opts = options && typeof options === 'object' ? options : {};
    const allowPrivateLan = opts.allowPrivateLan === true;
    const allowTailscale = opts.allowTailscale === true;

    const ipv4 = parseCanonicalIpv4(clean);
    if (ipv4 !== null) {
        const [a, b, c] = ipv4;

        // 0.0.0.0/8 ("This network") & 127.0.0.0/8 (Loopback)
        if (a === 0 || a === 127) return true;

        // 169.254.0.0/16 (Link-local & AWS/GCP/Azure Cloud Metadata 169.254.169.254 — ALWAYS blocked)
        if (a === 169 && b === 254) return true;

        // 100.64.0.0/10 (RFC 6598 Shared CGNAT / Tailscale)
        if (a === 100 && b >= 64 && b <= 127) {
            return !allowTailscale;
        }

        // RFC 1918 Private LAN (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)
        if (
            a === 10 ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168)
        ) {
            return !allowPrivateLan;
        }

        // 192.0.0.0/24 (IETF Protocol Assignments) & 192.0.2.0/24 (TEST-NET-1)
        if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;

        // 198.18.0.0/15 (Benchmarking)
        if (a === 198 && (b === 18 || b === 19)) return true;

        // 198.51.100.0/24 (TEST-NET-2)
        if (a === 198 && b === 51 && c === 100) return true;

        // 203.0.113.0/24 (TEST-NET-3)
        if (a === 203 && b === 0 && c === 113) return true;

        // 224.0.0.0/4 (Multicast) + 240.0.0.0/4 (Reserved) + 255.255.255.255 (Broadcast)
        if (a >= 224) return true;

        return false;
    }

    if (net.isIP(clean) === 6) {
        const h = parseIpv6Hextets(clean);
        if (!h) return true;

        const zero0To4 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;

        // Unspecified (::), Loopback (::1), and deprecated IPv4-compatible IPv6 (::/96) — ALWAYS blocked
        if (zero0To4 && h[5] === 0) {
            return true;
        }

        // IPv4-mapped IPv6 (::ffff:0:0/96) & SIIT IPv4-translated IPv6 (::ffff:0:0:0/96) — ALWAYS blocked
        if (
            (zero0To4 && h[5] === 0xffff) ||
            (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0)
        ) {
            return true;
        }

        // NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48) — ALWAYS blocked
        if (
            h[0] === 0x0064 &&
            h[1] === 0xff9b &&
            ((h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) || h[2] === 0x0001)
        ) {
            return true;
        }

        // Discard-Only Prefix (100::/64, RFC 6666) — ALWAYS blocked
        if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
            return true;
        }

        // 6to4 (2002::/16) — ALWAYS blocked per INV-LEGO-13
        if (h[0] === 0x2002) {
            return true;
        }

        // IETF Protocol Assignments (2001::/23: Teredo 2001:0000::/32, Benchmarking 2001:2::/48, ORCHID/v2 2001:10::/28, 2001:20::/28) & Documentation (2001:db8::/32, 3fff::/20)
        if (h[0] === 0x2001 && (h[1] <= 0x01ff || h[1] === 0x0db8)) {
            return true;
        }
        if (h[0] === 0x3fff && (h[1] & 0xf000) === 0x0000) {
            return true;
        }

        // Link-local (fe80::/10), deprecated Site-local (fec0::/10), and Multicast (ff00::/8)
        if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0 || (h[0] & 0xff00) === 0xff00) {
            return true;
        }

        // Unique Local Addresses (fc00::/7), unconditionally blocking AWS EC2 IPv6 IMDS (fd00:ec2::254)
        if ((h[0] & 0xfe00) === 0xfc00) {
            if (
                h[0] === 0xfd00 &&
                h[1] === 0x0ec2 &&
                h[2] === 0 &&
                h[3] === 0 &&
                h[4] === 0 &&
                h[5] === 0 &&
                h[6] === 0 &&
                h[7] === 0x0254
            ) {
                return true;
            }
            return !allowPrivateLan;
        }

        // Only IANA Global Unicast (2000::/3) is globally routable; all other IETF reserved prefixes fail closed
        return (h[0] & 0xe000) !== 0x2000;
    }

    // Any non-canonical IPv4 (octal, hex, shorthand, single-integer) or non-IP string fails closed
    return true;
}

/**
 * Extract the un-canonicalized host token from a raw URL string prior to WHATWG `new URL()` rewriting.
 *
 * @param {string} urlStr - Raw URL string
 * @returns {string}
 */
function extractRawAuthorityHost(urlStr) {
    const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:[\/\\]{2}([^\/\\?#]*)/.exec(urlStr);
    if (!match) return '';
    let authority = match[1];
    const atIdx = authority.lastIndexOf('@');
    if (atIdx !== -1) {
        authority = authority.slice(atIdx + 1);
    }
    if (authority.startsWith('[')) {
        const closeIdx = authority.indexOf(']');
        return closeIdx !== -1 ? authority.slice(1, closeIdx) : authority;
    }
    const colonIdx = authority.indexOf(':');
    const hostPart = colonIdx !== -1 ? authority.slice(0, colonIdx) : authority;
    try {
        return decodeURIComponent(hostPart);
    } catch {
        return hostPart;
    }
}

/**
 * Detect non-canonical numeric/hex/octal IP obfuscation hostnames (e.g. `2130706433`, `0x7f000001`,
 * `0177.0.0.1`, `127.1`) before DNS resolution.
 *
 * @param {string} candidate - Lowercased or raw non-IPv6 hostname
 * @returns {boolean}
 */
function isSuspiciousNumericHost(candidate) {
    if (!candidate || candidate.includes(':')) return false;
    const stripped = candidate.trim().toLowerCase().replace(/\.+$/, '');
    if (!stripped) return false;
    if (parseCanonicalIpv4(stripped) !== null) return false;
    if (PURE_DIGITS_RE.test(stripped) || PURE_HEX_RE.test(stripped)) return true;

    const segments = stripped.split('.');
    if (
        segments.length >= 2 &&
        segments.every((seg) => seg.length > 0 && (PURE_DIGITS_RE.test(seg) || PURE_HEX_RE.test(seg)))
    ) {
        return true;
    }
    return false;
}

/**
 * Normalize `dns.lookup` / custom `lookupFn` outputs into `{ address, family }[]`.
 *
 * @param {unknown} rawResult - Lookup output
 * @returns {Array<{ address: string, family: number }>}
 */
function normalizeLookupResult(rawResult) {
    if (rawResult === null || rawResult === undefined) return [];
    const list = Array.isArray(rawResult) ? rawResult : [rawResult];
    const entries = [];
    for (const item of list) {
        if (typeof item === 'string') {
            const addr = item.trim();
            entries.push({ address: addr, family: net.isIP(addr) || 4 });
        } else if (item && typeof item === 'object') {
            const addr = typeof item.address === 'string' ? item.address.trim() : '';
            const fam = Number.isInteger(item.family) ? item.family : net.isIP(addr) || 4;
            entries.push({ address: addr, family: fam });
        } else {
            entries.push({ address: '', family: 0 });
        }
    }
    return entries;
}

/**
 * Validate an outbound URL against SSRF protocol, credential, allowlist, reserved-hostname,
 * IP-obfuscation, and multi-record DNS rules (`INV-LEGO-13`, `INV-LEGO-01`).
 * Never throws; always resolves to an `okEnvelope` or `errorEnvelope`.
 *
 * @param {string|URL} rawUrl - Outbound target URL
 * @param {object} [options={}] - Validation options
 * @param {string[]} [options.allowedProtocols=['https:', 'http:']] - Allowed URL schemes
 * @param {boolean} [options.allowPrivateLan=false] - Allow RFC1918 / ULA / `.local` targets
 * @param {boolean} [options.allowTailscale=false] - Allow Tailscale `100.64.0.0/10` targets
 * @param {string[]|Set<string>|null} [options.allowedHosts=null] - Optional exact host allowlist
 * @param {Function|null} [options.lookupFn=null] - Optional async DNS resolver override `(hostname) => Promise<...>`
 * @param {string} [options.tool='security.ssrf'] - Originating tool identifier
 * @returns {Promise<{ ok: boolean, tool: string, summary: string, data?: { url: string, hostname: string, port: string, resolvedAddresses: string[] }, error?: { code: string, message: string, details?: unknown } }>}
 */
export async function validateOutboundUrl(rawUrl, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const safeTool =
        typeof opts.tool === 'string' && opts.tool.trim().length > 0
            ? opts.tool.trim()
            : 'security.ssrf';
    const allowedProtocols = opts.allowedProtocols ?? ['https:', 'http:'];
    const allowPrivateLan = opts.allowPrivateLan === true;
    const allowTailscale = opts.allowTailscale === true;
    const allowedHosts = opts.allowedHosts ?? null;
    const lookupFn = typeof opts.lookupFn === 'function' ? opts.lookupFn : null;

    try {
        if (typeof rawUrl !== 'string' && !(rawUrl instanceof URL)) {
            return errorEnvelope('SSRF_INVALID_URL', 'Outbound URL must be a non-empty string', null, safeTool);
        }

        const urlStr = String(rawUrl).trim();
        if (!urlStr || /[\r\n\0]/.test(urlStr)) {
            return errorEnvelope('SSRF_INVALID_URL', 'Malformed or empty outbound URL', null, safeTool);
        }

        let parsed;
        try {
            parsed = new URL(urlStr);
        } catch {
            return errorEnvelope('SSRF_INVALID_URL', 'Invalid URL syntax', { url: urlStr }, safeTool);
        }

        const normalizedProtocols = Array.isArray(allowedProtocols)
            ? allowedProtocols
                  .filter((p) => typeof p === 'string' && p.trim().length > 0)
                  .map((p) => {
                      const lower = p.trim().toLowerCase();
                      return lower.endsWith(':') ? lower : `${lower}:`;
                  })
            : [];

        if (!normalizedProtocols.includes(parsed.protocol.toLowerCase())) {
            return errorEnvelope(
                'SSRF_BLOCKED_PROTOCOL',
                `Outbound protocol "${parsed.protocol}" is not permitted`,
                { protocol: parsed.protocol },
                safeTool
            );
        }

        if (
            parsed.username ||
            parsed.password ||
            /^[a-zA-Z][a-zA-Z0-9+.-]*:[\/\\]{2}[^\/\\?#]*@/.test(urlStr)
        ) {
            return errorEnvelope(
                'SSRF_CREDENTIALS_FORBIDDEN',
                'Embedded URL credentials (username/password) are forbidden',
                null,
                safeTool
            );
        }

        const rawAuthorityHost = extractRawAuthorityHost(urlStr);
        const bracketStrippedHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        const hostname = bracketStrippedHost.replace(/\.+$/, '');

        if (!hostname || hostname.startsWith('.') || hostname.includes('..')) {
            return errorEnvelope('SSRF_INVALID_URL', 'Outbound URL hostname is invalid', { hostname }, safeTool);
        }

        if (allowedHosts !== null && allowedHosts !== undefined) {
            if (!Array.isArray(allowedHosts) && !(allowedHosts instanceof Set)) {
                return errorEnvelope(
                    'SSRF_HOST_NOT_ALLOWED',
                    'Invalid allowedHosts allowlist configuration',
                    { hostname },
                    safeTool
                );
            }
            const allowedSet = new Set();
            for (const entry of allowedHosts) {
                if (typeof entry === 'string' && entry.trim().length > 0) {
                    allowedSet.add(entry.trim().replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, ''));
                }
            }
            if (!allowedSet.has(hostname)) {
                return errorEnvelope(
                    'SSRF_HOST_NOT_ALLOWED',
                    `Outbound host "${hostname}" is not in allowedHosts`,
                    { hostname },
                    safeTool
                );
            }
        }

        // Cloud metadata hostnames are ALWAYS forbidden, even when allowPrivateLan === true
        if (
            hostname === 'metadata.google.internal' ||
            hostname.endsWith('.metadata.google.internal') ||
            hostname === 'metadata.goog'
        ) {
            return errorEnvelope(
                'SSRF_PRIVATE_IP',
                `Outbound access to cloud metadata host "${hostname}" is forbidden`,
                { hostname },
                safeTool
            );
        }

        // Localhost / mDNS / generic metadata hostnames are blocked unless allowPrivateLan === true
        if (
            !allowPrivateLan &&
            (hostname === 'localhost' ||
                hostname.endsWith('.localhost') ||
                hostname.endsWith('.local') ||
                hostname === 'metadata' ||
                hostname === 'instance-data')
        ) {
            return errorEnvelope(
                'SSRF_PRIVATE_IP',
                `Outbound access to reserved host "${hostname}" is forbidden`,
                { hostname },
                safeTool
            );
        }

        // Reject octal, hex, shorthand, or single-integer IP obfuscation before DNS resolution
        if (isSuspiciousNumericHost(rawAuthorityHost) || isSuspiciousNumericHost(hostname)) {
            return errorEnvelope(
                'SSRF_PRIVATE_IP',
                `Non-canonical numeric/hex/octal IP hostname "${rawAuthorityHost || hostname}" is forbidden`,
                { hostname: rawAuthorityHost || hostname },
                safeTool
            );
        }

        if (bracketStrippedHost.includes('%') || rawAuthorityHost.includes('%')) {
            return errorEnvelope(
                'SSRF_PRIVATE_IP',
                'IPv6 zone indices are forbidden in outbound URLs',
                { hostname },
                safeTool
            );
        }

        const defaultPort =
            parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '';
        const port = parsed.port || defaultPort;
        const ipPolicy = { allowPrivateLan, allowTailscale };

        if (net.isIP(hostname) !== 0) {
            if (isPrivateOrReservedIp(hostname, ipPolicy)) {
                return errorEnvelope(
                    'SSRF_PRIVATE_IP',
                    `Outbound IP "${hostname}" is private or reserved`,
                    { hostname, blockedAddress: hostname },
                    safeTool
                );
            }
            return okEnvelope(safeTool, 'Outbound URL validated', {
                url: parsed.toString(),
                hostname,
                port,
                resolvedAddresses: [hostname],
            });
        }

        const resolveHost =
            lookupFn || ((host) => dns.promises.lookup(host, { all: true, verbatim: true }));

        let rawResolved;
        try {
            rawResolved = await resolveHost(hostname);
        } catch (err) {
            return errorEnvelope(
                'SSRF_DNS_FAILED',
                `DNS resolution failed for "${hostname}": ${err?.message || 'lookup error'}`,
                { hostname },
                safeTool
            );
        }

        const entries = normalizeLookupResult(rawResolved);
        if (entries.length === 0) {
            return errorEnvelope(
                'SSRF_DNS_FAILED',
                `DNS resolution returned zero addresses for "${hostname}"`,
                { hostname },
                safeTool
            );
        }

        const resolvedAddresses = [];
        for (const entry of entries) {
            if (isPrivateOrReservedIp(entry.address, ipPolicy)) {
                return errorEnvelope(
                    'SSRF_PRIVATE_IP',
                    `Host "${hostname}" resolved to private or reserved IP "${entry.address}"`,
                    { hostname, blockedAddress: entry.address },
                    safeTool
                );
            }
            resolvedAddresses.push(entry.address);
        }

        return okEnvelope(safeTool, 'Outbound URL validated', {
            url: parsed.toString(),
            hostname,
            port,
            resolvedAddresses,
        });
    } catch (err) {
        return errorEnvelope(
            'SSRF_INVALID_URL',
            err?.message || 'Failed to validate outbound URL',
            null,
            safeTool
        );
    }
}

/**
 * Build a socket-connect `lookup` callback enforcing `isPrivateOrReservedIp` right at TCP/TLS connect time
 * so TOCTOU DNS rebinding between `validateOutboundUrl` and `fetch` cannot reach internal IPs.
 *
 * @param {object} params - Lookup policy
 * @param {boolean} params.allowPrivateLan - Allow RFC1918/ULA
 * @param {boolean} params.allowTailscale - Allow Tailscale CGNAT
 * @param {Function|null} params.lookupFn - Optional injected async resolver
 * @returns {(hostname: string, opts: any, cb: Function) => void}
 */
function createSsrfConnectLookup({ allowPrivateLan, allowTailscale, lookupFn }) {
    const ipPolicy = { allowPrivateLan, allowTailscale };
    const resolveHost =
        lookupFn || ((host) => dns.promises.lookup(host, { all: true, verbatim: true }));

    return (rawHostname, lookupOpts, callback) => {
        const cb = typeof lookupOpts === 'function' ? lookupOpts : callback;
        const opts = typeof lookupOpts === 'object' && lookupOpts !== null ? lookupOpts : {};
        const cleanHost = String(rawHostname || '')
            .trim()
            .replace(/^\[|\]$/g, '')
            .toLowerCase()
            .replace(/\.+$/, '');

        const failSsrf = (blockedAddress, message) => {
            const err = new Error(message);
            err.code = 'SSRF_PRIVATE_IP';
            err.hostname = cleanHost;
            err.blockedAddress = blockedAddress;
            cb(err);
        };

        if (
            !cleanHost ||
            cleanHost === 'metadata.google.internal' ||
            cleanHost.endsWith('.metadata.google.internal') ||
            cleanHost === 'metadata.goog'
        ) {
            failSsrf(cleanHost, `Outbound connect to cloud metadata host "${cleanHost}" is forbidden`);
            return;
        }

        if (net.isIP(cleanHost) !== 0) {
            if (isPrivateOrReservedIp(cleanHost, ipPolicy)) {
                failSsrf(cleanHost, `Outbound connect to private or reserved IP "${cleanHost}" is forbidden`);
                return;
            }
            const family = net.isIP(cleanHost);
            if (opts.all) {
                cb(null, [{ address: cleanHost, family }]);
            } else {
                cb(null, cleanHost, family);
            }
            return;
        }

        Promise.resolve()
            .then(() => resolveHost(cleanHost))
            .then((rawResolved) => {
                const entries = normalizeLookupResult(rawResolved);
                if (entries.length === 0) {
                    const dnsErr = new Error(`DNS resolution returned zero addresses for "${cleanHost}"`);
                    dnsErr.code = 'SSRF_DNS_FAILED';
                    dnsErr.hostname = cleanHost;
                    cb(dnsErr);
                    return;
                }

                for (const entry of entries) {
                    if (isPrivateOrReservedIp(entry.address, ipPolicy)) {
                        failSsrf(
                            entry.address,
                            `DNS rebinding blocked: "${cleanHost}" resolved to "${entry.address}"`
                        );
                        return;
                    }
                }

                const requestedFamily = opts.family === 4 || opts.family === 6 ? opts.family : 0;
                const matching = requestedFamily
                    ? entries.filter((e) => e.family === requestedFamily)
                    : entries;
                const finalEntries = matching.length > 0 ? matching : entries;

                if (opts.all) {
                    cb(null, finalEntries);
                } else {
                    cb(null, finalEntries[0].address, finalEntries[0].family);
                }
            })
            .catch((err) => {
                const dnsErr = new Error(
                    `DNS resolution failed for "${cleanHost}": ${err?.message || 'lookup error'}`
                );
                dnsErr.code = err?.code === 'SSRF_PRIVATE_IP' ? 'SSRF_PRIVATE_IP' : 'SSRF_DNS_FAILED';
                dnsErr.hostname = cleanHost;
                cb(dnsErr);
            });
    };
}

/**
 * Retrieve a cached module-level `undici` `Agent` when `!lookupFn`, or create a short-keepalive
 * per-call `Agent` when a custom `lookupFn` is supplied (so response body streams stay readable
 * after `safeFetch` resolves without premature `agent.close()`).
 *
 * @param {object} params - Agent options
 * @param {boolean} params.allowPrivateLan - Allow RFC1918/ULA
 * @param {boolean} params.allowTailscale - Allow Tailscale CGNAT
 * @param {Function|null} params.lookupFn - Optional injected async resolver
 * @returns {any}
 */
function getSsrfDispatcher({ allowPrivateLan, allowTailscale, lookupFn }) {
    if (!UndiciAgent) return null;

    if (lookupFn) {
        return new UndiciAgent({
            keepAliveTimeout: 1,
            keepAliveMaxTimeout: 1,
            connect: {
                lookup: createSsrfConnectLookup({ allowPrivateLan, allowTailscale, lookupFn }),
            },
        });
    }

    const cacheKey = `${Boolean(allowPrivateLan)}:${Boolean(allowTailscale)}`;
    let cached = CACHED_SSRF_AGENTS.get(cacheKey);
    if (!cached) {
        cached = new UndiciAgent({
            keepAliveTimeout: 5_000,
            keepAliveMaxTimeout: 15_000,
            connect: {
                lookup: createSsrfConnectLookup({ allowPrivateLan, allowTailscale, lookupFn: null }),
            },
        });
        CACHED_SSRF_AGENTS.set(cacheKey, cached);
    }
    return cached;
}

/**
 * Clone arbitrary `RequestInit['headers']` (`Headers`, tuple array, or plain object) into a plain object.
 *
 * @param {Headers|Array<[string, string]>|Record<string, string>|undefined|null} rawHeaders - Input headers
 * @returns {Record<string, string>}
 */
function cloneRequestHeaders(rawHeaders) {
    const out = {};
    if (!rawHeaders) return out;
    if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
        for (const [k, v] of rawHeaders.entries()) {
            out[k] = v;
        }
        return out;
    }
    if (Array.isArray(rawHeaders)) {
        for (const entry of rawHeaders) {
            if (Array.isArray(entry) && entry.length >= 2 && entry[0] != null && entry[1] != null) {
                const key = String(entry[0]);
                if (!FORBIDDEN_HEADER_KEYS.has(key)) {
                    out[key] = String(entry[1]);
                }
            }
        }
        return out;
    }
    if (typeof rawHeaders === 'object') {
        for (const [k, v] of Object.entries(rawHeaders)) {
            if (v !== undefined && v !== null && !FORBIDDEN_HEADER_KEYS.has(k)) {
                out[k] = String(v);
            }
        }
    }
    return out;
}

/**
 * Remove headers matching a lowercase name set without mutating the source object.
 *
 * @param {Record<string, string>} headersObj - Cloned headers record
 * @param {Set<string>} lowerNamesToRemove - Lowercase header names to strip
 * @returns {Record<string, string>}
 */
function stripHeaderNames(headersObj, lowerNamesToRemove) {
    const next = {};
    for (const [k, v] of Object.entries(headersObj)) {
        if (!lowerNamesToRemove.has(k.toLowerCase())) {
            next[k] = v;
        }
    }
    return next;
}

/**
 * Read a single response header case-insensitively across `Headers`, `Map`, and plain object mocks.
 *
 * @param {any} headers - Response headers container
 * @param {string} name - Header name
 * @returns {string|null}
 */
function getResponseHeader(headers, name) {
    if (!headers || typeof headers !== 'object') return null;
    if (typeof headers.get === 'function') {
        const val = headers.get(name);
        if (val !== undefined && val !== null) return String(val);
        const lowerVal = headers.get(name.toLowerCase());
        return lowerVal !== undefined && lowerVal !== null ? String(lowerVal) : null;
    }
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === target && v !== undefined && v !== null) {
            return String(v);
        }
    }
    return null;
}

/**
 * Convert response headers into a plain `Record<string, string>`.
 *
 * @param {any} headers - Response headers container
 * @returns {Record<string, string>}
 */
function serializeResponseHeaders(headers) {
    if (!headers || typeof headers !== 'object') return {};
    if (typeof headers.entries === 'function') {
        return Object.fromEntries(headers.entries());
    }
    const out = {};
    for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined && v !== null && !FORBIDDEN_HEADER_KEYS.has(k)) {
            out[k.toLowerCase()] = String(v);
        }
    }
    return out;
}

/**
 * Perform a DNS-rebinding-safe, redirect-validated outbound HTTP fetch (`INV-LEGO-13`, `INV-LEGO-03`).
 * Never throws; returns a deterministic `INV-LEGO-01` `okEnvelope` or `errorEnvelope`.
 *
 * @param {string|URL} rawUrl - Outbound target URL
 * @param {RequestInit} [init={}] - Standard `fetch` request init
 * @param {object} [options={}] - Security & transport options
 * @param {number} [options.maxRedirects=3] - Maximum validated redirect hops (`0` disables redirects)
 * @param {number} [options.timeoutMs=15000] - Total request timeout across redirects in milliseconds
 * @param {string[]} [options.allowedProtocols=['https:', 'http:']] - Allowed URL schemes
 * @param {boolean} [options.allowPrivateLan=false] - Allow RFC1918 / ULA / `.local` targets
 * @param {boolean} [options.allowTailscale=false] - Allow Tailscale `100.64.0.0/10` targets
 * @param {string[]|Set<string>|null} [options.allowedHosts=null] - Optional exact host allowlist
 * @param {Function|null} [options.lookupFn=null] - Optional async DNS resolver override
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch] - Fetch implementation override for testing
 * @param {string} [options.tool='security.fetch'] - Originating tool identifier
 * @returns {Promise<{ ok: boolean, tool: string, summary: string, data?: { status: number, url: string, redirected: boolean, redirects: number, headers: Record<string, string>, response: Response }, error?: { code: string, message: string, details?: unknown } }>}
 */
export async function safeFetch(rawUrl, init = {}, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const safeTool =
        typeof opts.tool === 'string' && opts.tool.trim().length > 0
            ? opts.tool.trim()
            : 'security.fetch';
    const rawMaxRedirects = opts.maxRedirects !== undefined ? Number(opts.maxRedirects) : 3;
    const safeMaxRedirects = Number.isFinite(rawMaxRedirects)
        ? Math.max(0, Math.trunc(rawMaxRedirects))
        : 3;
    const rawTimeoutMs = opts.timeoutMs !== undefined ? Number(opts.timeoutMs) : 15_000;
    const safeTimeoutMs =
        Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0 ? Math.max(1, Math.trunc(rawTimeoutMs)) : 15_000;
    const allowedProtocols = opts.allowedProtocols ?? ['https:', 'http:'];
    const allowPrivateLan = opts.allowPrivateLan === true;
    const allowTailscale = opts.allowTailscale === true;
    const allowedHosts = opts.allowedHosts ?? null;
    const lookupFn = typeof opts.lookupFn === 'function' ? opts.lookupFn : null;
    const fetchImpl = opts.fetchImpl !== undefined ? opts.fetchImpl : globalThis.fetch;

    if (typeof fetchImpl !== 'function') {
        return errorEnvelope('FETCH_FAILED', 'fetchImpl must be a function', null, safeTool);
    }

    const baseInit = init && typeof init === 'object' ? init : {};
    const {
        signal: callerSignal,
        redirect: _ignoredRedirect,
        dispatcher: _ignoredDispatcher,
        headers: initialHeaders,
        ...restInit
    } = /** @type {Record<string, any>} */ (baseInit);

    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => {
        if (!controller.signal.aborted) {
            controller.abort(
                callerSignal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
            );
        }
    };

    if (callerSignal) {
        if (callerSignal.aborted) {
            onCallerAbort();
        } else if (typeof callerSignal.addEventListener === 'function') {
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }
    }

    const timer = setTimeout(() => {
        timedOut = true;
        if (!controller.signal.aborted) {
            controller.abort(
                new DOMException(`Outbound fetch timed out after ${safeTimeoutMs}ms`, 'TimeoutError')
            );
        }
    }, safeTimeoutMs);
    timer.unref?.();

    const useNativeUndici =
        fetchImpl === globalThis.fetch &&
        fetchImpl === NATIVE_GLOBAL_FETCH &&
        typeof undiciFetch === 'function' &&
        Boolean(UndiciAgent);

    const dispatcher =
        fetchImpl === globalThis.fetch
            ? getSsrfDispatcher({ allowPrivateLan, allowTailscale, lookupFn })
            : null;
    const activeFetch = useNativeUndici ? undiciFetch : fetchImpl;

    let currentUrl = typeof rawUrl === 'string' || rawUrl instanceof URL ? String(rawUrl) : '';
    let currentHeaders = cloneRequestHeaders(initialHeaders);
    let currentInit = { ...restInit };
    let hops = 0;

    try {
        while (hops <= safeMaxRedirects) {
            if (controller.signal.aborted) {
                return errorEnvelope(
                    'FETCH_ABORTED',
                    timedOut
                        ? `Outbound fetch timed out after ${safeTimeoutMs}ms`
                        : 'Outbound fetch was aborted',
                    { url: currentUrl, timedOut },
                    safeTool
                );
            }

            const check = await validateOutboundUrl(currentUrl, {
                allowedProtocols,
                allowPrivateLan,
                allowTailscale,
                allowedHosts,
                lookupFn,
                tool: safeTool,
            });
            if (!check.ok) {
                return check;
            }
            currentUrl = check.data.url;

            const requestInit = {
                ...currentInit,
                ...(Object.keys(currentHeaders).length > 0 ? { headers: { ...currentHeaders } } : {}),
                redirect: 'manual',
                signal: controller.signal,
                ...(dispatcher ? { dispatcher } : {}),
            };

            const res = await activeFetch(currentUrl, requestInit);
            const status = Number(res?.status) || 0;

            if (REDIRECT_STATUS_CODES.has(status)) {
                res?.body?.cancel?.().catch(() => {});

                const location = getResponseHeader(res?.headers, 'location');
                if (!location || !location.trim() || /[\r\n]/.test(location)) {
                    return errorEnvelope(
                        'SSRF_INVALID_REDIRECT',
                        `Redirect response (${status}) is missing a valid Location header`,
                        { status, url: currentUrl },
                        safeTool
                    );
                }

                if (hops >= safeMaxRedirects) {
                    return errorEnvelope(
                        'SSRF_TOO_MANY_REDIRECTS',
                        `Exceeded maximum redirect hops (${safeMaxRedirects})`,
                        { maxRedirects: safeMaxRedirects, url: currentUrl, location },
                        safeTool
                    );
                }

                let nextParsed;
                let currentParsed;
                try {
                    currentParsed = new URL(currentUrl);
                    nextParsed = new URL(location, currentUrl);
                } catch {
                    return errorEnvelope(
                        'SSRF_INVALID_REDIRECT',
                        `Malformed redirect Location URL "${location}"`,
                        { status, url: currentUrl, location },
                        safeTool
                    );
                }

                if (nextParsed.origin !== currentParsed.origin) {
                    currentHeaders = stripHeaderNames(currentHeaders, CROSS_ORIGIN_SENSITIVE_HEADERS);
                }

                const currentMethod = String(currentInit.method || 'GET').toUpperCase();
                if (
                    (status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
                    ((status === 301 || status === 302) && currentMethod === 'POST')
                ) {
                    currentInit = { ...currentInit, method: 'GET' };
                    delete currentInit.body;
                    currentHeaders = stripHeaderNames(currentHeaders, BODY_SPECIFIC_HEADERS);
                }

                currentUrl = nextParsed.toString();
                hops += 1;
                continue;
            }

            return okEnvelope(safeTool, `Fetched ${currentUrl} (${status})`, {
                status,
                url: currentUrl,
                redirected: hops > 0,
                redirects: hops,
                headers: serializeResponseHeaders(res?.headers),
                response: res,
            });
        }

        return errorEnvelope(
            'SSRF_TOO_MANY_REDIRECTS',
            `Exceeded maximum redirect hops (${safeMaxRedirects})`,
            { maxRedirects: safeMaxRedirects, url: currentUrl },
            safeTool
        );
    } catch (err) {
        const cause = err?.cause || err;
        if (
            timedOut ||
            controller.signal.aborted ||
            err?.name === 'AbortError' ||
            err?.name === 'TimeoutError' ||
            err?.code === 'ABORT_ERR' ||
            cause?.name === 'AbortError' ||
            cause?.name === 'TimeoutError'
        ) {
            return errorEnvelope(
                'FETCH_ABORTED',
                timedOut
                    ? `Outbound fetch timed out after ${safeTimeoutMs}ms`
                    : err?.message || 'Outbound fetch was aborted',
                { url: currentUrl, timedOut },
                safeTool
            );
        }

        if (cause?.code === 'SSRF_PRIVATE_IP') {
            return errorEnvelope(
                'SSRF_PRIVATE_IP',
                cause.message || 'DNS rebinding to private or reserved IP blocked at socket connect',
                {
                    url: currentUrl,
                    ...(cause.hostname ? { hostname: cause.hostname } : {}),
                    ...(cause.blockedAddress ? { blockedAddress: cause.blockedAddress } : {}),
                },
                safeTool
            );
        }

        if (cause?.code === 'SSRF_DNS_FAILED') {
            return errorEnvelope(
                'SSRF_DNS_FAILED',
                cause.message || 'DNS resolution failed at socket connect',
                {
                    url: currentUrl,
                    ...(cause.hostname ? { hostname: cause.hostname } : {}),
                },
                safeTool
            );
        }

        return errorEnvelope(
            'FETCH_FAILED',
            cause?.message || err?.message || 'Outbound HTTP fetch failed',
            {
                url: currentUrl,
                ...(cause?.code ? { code: cause.code } : {}),
            },
            safeTool
        );
    } finally {
        clearTimeout(timer);
        if (callerSignal && typeof callerSignal.removeEventListener === 'function') {
            callerSignal.removeEventListener('abort', onCallerAbort);
        }
    }
}

/**
 * Sanitize a positive integer option with a fallback and floor value.
 *
 * @param {unknown} rawValue - Candidate numeric option
 * @param {number} fallback - Default value when missing/non-positive/NaN
 * @param {number} minFloor - Minimum allowed integer
 * @returns {number}
 */
function sanitizePositiveInt(rawValue, fallback, minFloor) {
    const num = Number(rawValue);
    if (!Number.isFinite(num) || num <= 0) {
        return Math.max(minFloor, fallback);
    }
    return Math.max(minFloor, Math.trunc(num));
}

/**
 * Normalize a caller rate-limit bucket key to a bounded `<= 256` char string without CR/LF.
 *
 * @param {unknown} rawKey - Raw client identifier
 * @returns {string}
 */
function normalizeBucketKey(rawKey) {
    const str =
        rawKey === undefined || rawKey === null
            ? ''
            : String(rawKey).replace(/[\r\n]+/g, '').trim();
    return (str || 'anonymous').slice(0, 256);
}

/**
 * Extract client IP key from a Node `IncomingMessage` / Express `req`.
 *
 * @param {any} req - Node/Express request
 * @param {boolean} trustProxy - Whether to read `X-Forwarded-For`
 * @returns {string}
 */
function defaultNodeKeyFromRequest(req, trustProxy) {
    if (trustProxy) {
        const rawXff = Array.isArray(req?.headers?.['x-forwarded-for'])
            ? req.headers['x-forwarded-for'][0]
            : req?.headers?.['x-forwarded-for'];
        if (typeof rawXff === 'string' && rawXff.trim().length > 0) {
            const firstIp = rawXff.split(',')[0].trim();
            if (firstIp) return firstIp;
        }
    }
    return (
        req?.ip ||
        req?.socket?.remoteAddress ||
        req?.connection?.remoteAddress ||
        'anonymous'
    );
}

/**
 * Extract client IP key from a Web `Request` (Cloudflare Workers / Edge).
 *
 * @param {Request|any} request - Web `Request`
 * @returns {string}
 */
function defaultEdgeKeyFromRequest(request) {
    const cfIp = request?.headers?.get?.('cf-connecting-ip');
    if (typeof cfIp === 'string' && cfIp.trim().length > 0) {
        return cfIp.trim();
    }
    const xff = request?.headers?.get?.('x-forwarded-for');
    if (typeof xff === 'string' && xff.trim().length > 0) {
        const firstIp = xff.split(',')[0].trim();
        if (firstIp) return firstIp;
    }
    return 'anonymous';
}

/**
 * Write HTTP `429` JSON envelope across Express `res`, native `http.ServerResponse`, and test mocks.
 *
 * @param {any} res - Outgoing HTTP response
 * @param {object} envelope - `RATE_LIMITED` error envelope
 * @param {Record<string, string>} rateHeaders - Rate limit response headers
 */
function writeNodeRateLimitedResponse(res, envelope, rateHeaders) {
    if (!res || res.writableEnded || res.destroyed || res.headersSent) return;
    const serialized = JSON.stringify(envelope);
    const allHeaders = {
        ...rateHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(serialized, 'utf8')),
    };

    if (typeof res.setHeader === 'function') {
        res.statusCode = 429;
        for (const [k, v] of Object.entries(allHeaders)) {
            res.setHeader(k, v);
        }
    } else if (typeof res.writeHead === 'function') {
        res.writeHead(429, allHeaders);
    }

    if (typeof res.end === 'function') {
        res.end(serialized);
    } else if (typeof res.status === 'function' && typeof res.json === 'function') {
        res.status(429).json(envelope);
    }
}

/**
 * Create a bounded-memory fixed-window rate limiter supporting direct `consume()`,
 * Express/Node HTTP `middleware()`, and Web-Standards Cloudflare Workers `edgeCheck()` (`INV-LEGO-13`).
 *
 * @param {object} [options={}] - Rate limiter configuration
 * @param {number} [options.windowMs=60000] - Fixed window duration in milliseconds (`>= 100`)
 * @param {number} [options.max=60] - Maximum allowed units per window (`>= 1`)
 * @param {number} [options.maxKeys=10000] - Maximum tracked keys before expired sweep + FIFO eviction (`>= 1`)
 * @param {() => number} [options.nowFn=Date.now] - Clock function returning epoch milliseconds
 * @param {string} [options.tool='security.rateLimit'] - Originating tool identifier for envelopes
 * @returns {{
 *   consume: (rawKey?: string, cost?: number) => {
 *     allowed: boolean,
 *     limit: number,
 *     remaining: number,
 *     resetMs: number,
 *     retryAfterSeconds: number,
 *     headers: Record<string, string>,
 *     envelope: { ok: boolean, tool: string, summary: string, data?: object, error?: object }
 *   },
 *   reset: (rawKey: string) => boolean,
 *   clear: () => void,
 *   size: () => number,
 *   middleware: (options?: { keyGenerator?: (req: any) => string, trustProxy?: boolean, cost?: number }) => (req: any, res: any, next?: Function) => any,
 *   edgeCheck: (request: Request, options?: { keyGenerator?: (request: Request) => string, corsHeaders?: Record<string, string>, cost?: number }) => {
 *     allowed: boolean,
 *     headers: Record<string, string>,
 *     limit: number,
 *     remaining: number,
 *     resetMs: number,
 *     retryAfterSeconds: number,
 *     envelope: object,
 *     response?: Response
 *   }
 * }}
 */
export function createRateLimiter(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const safeWindowMs = sanitizePositiveInt(opts.windowMs, 60_000, 100);
    const safeMax = sanitizePositiveInt(opts.max, 60, 1);
    const safeMaxKeys = sanitizePositiveInt(opts.maxKeys, 10_000, 1);
    const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
    const safeTool =
        typeof opts.tool === 'string' && opts.tool.trim().length > 0
            ? opts.tool.trim()
            : 'security.rateLimit';

    /** @type {Map<string, { count: number, resetAt: number }>} */
    const buckets = new Map();

    const sweepExpired = (now) => {
        for (const [k, entry] of buckets.entries()) {
            if (now >= entry.resetAt) {
                buckets.delete(k);
            }
        }
    };

    const safeNow = () => {
        const raw = Number(nowFn());
        return Number.isFinite(raw) ? raw : Date.now();
    };

    const consume = (rawKey = 'anonymous', cost = 1) => {
        const key = normalizeBucketKey(rawKey);
        const safeCost = sanitizePositiveInt(cost, 1, 1);
        const now = safeNow();

        let entry = buckets.get(key);
        if (entry) {
            // Refresh LRU order on active key hit; expire stale entries immediately
            buckets.delete(key);
            if (now >= entry.resetAt) {
                entry = undefined;
            } else {
                if (entry.resetAt - now > safeWindowMs) {
                    entry.resetAt = now + safeWindowMs;
                }
                buckets.set(key, entry);
            }
        }

        if (!entry) {
            if (buckets.size >= safeMaxKeys) {
                sweepExpired(now);
                while (buckets.size >= safeMaxKeys) {
                    const oldestKey = buckets.keys().next().value;
                    if (oldestKey === undefined) break;
                    buckets.delete(oldestKey);
                }
            }
            entry = {
                count: 0,
                resetAt: now + safeWindowMs,
            };
            buckets.set(key, entry);
        }

        const allowed = entry.count + safeCost <= safeMax;
        if (allowed) {
            entry.count += safeCost;
        }

        const remaining = Math.max(0, safeMax - entry.count);
        const retryAfterSeconds = allowed
            ? 0
            : Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

        const headers = {
            'X-RateLimit-Limit': String(safeMax),
            'X-RateLimit-Remaining': String(remaining),
            'X-RateLimit-Reset': String(Math.ceil(entry.resetAt / 1000)),
            ...(!allowed ? { 'Retry-After': String(retryAfterSeconds) } : {}),
        };

        const envelope = allowed
            ? okEnvelope(safeTool, 'Rate limit check passed', {
                  key,
                  remaining,
                  limit: safeMax,
              })
            : errorEnvelope(
                  'RATE_LIMITED',
                  `Rate limit exceeded; retry after ${retryAfterSeconds}s`,
                  { key, limit: safeMax, retryAfterSeconds },
                  safeTool
              );

        return {
            allowed,
            limit: safeMax,
            remaining,
            resetMs: entry.resetAt,
            retryAfterSeconds,
            headers,
            envelope,
        };
    };

    const refund = (rawKey = 'anonymous', cost = 1, expectedResetMs = null) => {
        const key = normalizeBucketKey(rawKey);
        const safeCost = sanitizePositiveInt(cost, 1, 1);
        const now = safeNow();
        const entry = buckets.get(key);

        if (!entry || now >= entry.resetAt) {
            return {
                refunded: false,
                key,
                limit: safeMax,
                remaining: safeMax,
                resetMs: entry ? entry.resetAt : 0,
            };
        }

        if (expectedResetMs !== null && expectedResetMs !== undefined && entry.resetAt !== expectedResetMs) {
            return {
                refunded: false,
                key,
                limit: safeMax,
                remaining: Math.max(0, safeMax - entry.count),
                resetMs: entry.resetAt,
            };
        }

        if (entry.count <= 0) {
            return {
                refunded: false,
                key,
                limit: safeMax,
                remaining: safeMax,
                resetMs: entry.resetAt,
            };
        }

        entry.count = Math.max(0, entry.count - safeCost);
        return {
            refunded: true,
            key,
            limit: safeMax,
            remaining: Math.max(0, safeMax - entry.count),
            resetMs: entry.resetAt,
        };
    };

    const reset = (rawKey) => buckets.delete(normalizeBucketKey(rawKey));

    const clear = () => {
        buckets.clear();
    };

    const size = () => buckets.size;

    const shouldRefundStatus = (statusCode, req, res, refundOnClientError, refundOnStatusCodes) => {
        if (!Number.isInteger(statusCode)) return false;
        if (typeof refundOnStatusCodes === 'function') {
            return Boolean(refundOnStatusCodes(statusCode, req, res));
        }
        if (Array.isArray(refundOnStatusCodes) || refundOnStatusCodes instanceof Set) {
            return Array.from(refundOnStatusCodes).includes(statusCode);
        }
        if (refundOnClientError) {
            return statusCode >= 400 && statusCode < 500 && statusCode !== 429;
        }
        return false;
    };

    const middleware = (mwOptions = {}) => {
        const mwOpts = mwOptions && typeof mwOptions === 'object' ? mwOptions : {};
        const keyGenerator = typeof mwOpts.keyGenerator === 'function' ? mwOpts.keyGenerator : null;
        const trustProxy = mwOpts.trustProxy === true;
        const cost = mwOpts.cost !== undefined ? mwOpts.cost : 1;
        const refundOnClientError = mwOpts.refundOnClientError === true;
        const refundOnStatusCodes = mwOpts.refundOnStatusCodes ?? null;

        return (req, res, next) => {
            const rawKey = keyGenerator
                ? keyGenerator(req)
                : defaultNodeKeyFromRequest(req, trustProxy);
            const result = consume(rawKey, cost);

            if (req && typeof req === 'object') {
                try {
                    req.rateLimit = result;
                } catch {
                    // Ignore frozen request mocks
                }
            }

            if (typeof res?.setHeader === 'function' && !res.headersSent) {
                for (const [k, v] of Object.entries(result.headers)) {
                    res.setHeader(k, v);
                }
            }

            if (!result.allowed) {
                writeNodeRateLimitedResponse(res, result.envelope, result.headers);
                return result;
            }

            if ((refundOnClientError || refundOnStatusCodes) && typeof res?.once === 'function') {
                let didRefund = false;
                res.once('finish', () => {
                    if (didRefund) return;
                    if (shouldRefundStatus(res.statusCode, req, res, refundOnClientError, refundOnStatusCodes)) {
                        didRefund = true;
                        refund(rawKey, cost, result.resetMs);
                    }
                });
            }

            if (typeof next === 'function') {
                return next();
            }
            return result;
        };
    };

    const edgeCheck = (request, edgeOptions = {}) => {
        const eOpts = edgeOptions && typeof edgeOptions === 'object' ? edgeOptions : {};
        const keyGenerator = typeof eOpts.keyGenerator === 'function' ? eOpts.keyGenerator : null;
        const corsHeaders =
            eOpts.corsHeaders && typeof eOpts.corsHeaders === 'object' ? eOpts.corsHeaders : {};
        const cost = eOpts.cost !== undefined ? eOpts.cost : 1;

        const rawKey = keyGenerator ? keyGenerator(request) : defaultEdgeKeyFromRequest(request);
        const normalizedKey = normalizeBucketKey(rawKey);
        const result = consume(normalizedKey, cost);

        if (result.allowed) {
            let cachedRefund = null;
            return {
                allowed: true,
                headers: result.headers,
                limit: result.limit,
                remaining: result.remaining,
                resetMs: result.resetMs,
                retryAfterSeconds: 0,
                envelope: result.envelope,
                refund: () => {
                    if (cachedRefund) {
                        return { ...cachedRefund, refunded: false };
                    }
                    cachedRefund = refund(normalizedKey, cost, result.resetMs);
                    return cachedRefund;
                },
            };
        }

        return {
            allowed: false,
            headers: result.headers,
            limit: result.limit,
            remaining: result.remaining,
            resetMs: result.resetMs,
            retryAfterSeconds: result.retryAfterSeconds,
            envelope: result.envelope,
            response: edgeErrorResponse(
                'RATE_LIMITED',
                `Rate limit exceeded; retry after ${result.retryAfterSeconds}s`,
                {
                    status: 429,
                    details: {
                        key: normalizedKey,
                        limit: result.limit,
                        retryAfterSeconds: result.retryAfterSeconds,
                    },
                    tool: safeTool,
                    headers: result.headers,
                    corsHeaders,
                }
            ),
        };
    };

    return {
        consume,
        refund,
        reset,
        clear,
        size,
        middleware,
        edgeCheck,
    };
}

/**
 * Compose isolated multi-bucket rate-limit tiers (`general`, `create`, `download`, etc.)
 * so high-frequency download redirects never starve control-plane traffic and synchronous
 * `4xx` pre-flight rejections refund only the mutation tier without relaxing the outer cap.
 *
 * @param {{
 *   windowMs?: number,
 *   nowFn?: () => number,
 *   tiers?: Record<string, {
 *     max?: number,
 *     windowMs?: number,
 *     maxKeys?: number,
 *     parent?: string | null,
 *     refundOnClientError?: boolean,
 *     tool?: string
 *   }>
 * }} [options={}]
 */
export function createTieredRateLimiter(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const defaultWindowMs = sanitizePositiveInt(opts.windowMs, 60_000, 100);
    const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : Date.now;
    const rawTiers =
        opts.tiers && typeof opts.tiers === 'object' && !Array.isArray(opts.tiers)
            ? opts.tiers
            : {
                  general: { max: 60, windowMs: defaultWindowMs, parent: null, refundOnClientError: false },
                  create: { max: 10, windowMs: defaultWindowMs, parent: 'general', refundOnClientError: true },
                  download: { max: 120, windowMs: defaultWindowMs, parent: null, refundOnClientError: false },
              };

    const tierMap = new Map();
    for (const [name, cfg] of Object.entries(rawTiers)) {
        const tierCfg = cfg && typeof cfg === 'object' ? cfg : {};
        const limiter = createRateLimiter({
            max: tierCfg.max ?? tierCfg.maxRequests ?? tierCfg.max_requests,
            windowMs: tierCfg.windowMs ?? tierCfg.window_ms ?? defaultWindowMs,
            maxKeys: tierCfg.maxKeys ?? tierCfg.max_keys,
            nowFn,
            tool: tierCfg.tool || `security.rateLimit.${name}`,
        });
        tierMap.set(name, {
            name,
            limiter,
            parent: typeof tierCfg.parent === 'string' && tierCfg.parent.trim() ? tierCfg.parent.trim() : null,
            refundOnClientError: (tierCfg.refundOnClientError ?? tierCfg.refund_on_client_error) === true,
        });
    }

    const resolveChain = (tierName) => {
        const chain = [];
        const visited = new Set();
        let current = tierMap.get(tierName);
        if (!current) {
            throw new Error(`Unknown rate-limit tier: "${String(tierName)}"`);
        }
        while (current) {
            if (visited.has(current.name)) {
                throw new Error(`Cyclic rate-limit tier parent chain at "${current.name}"`);
            }
            visited.add(current.name);
            chain.unshift(current);
            if (current.parent) {
                const next = tierMap.get(current.parent);
                if (!next) {
                    throw new Error(`Unknown parent rate-limit tier: "${current.parent}"`);
                }
                current = next;
            } else {
                current = null;
            }
        }
        return chain;
    };

    // Fail closed at construction if any tier references a missing or cyclic parent
    for (const name of tierMap.keys()) {
        resolveChain(name);
    }

    const consume = (tierName, rawKey = 'anonymous', cost = 1) => {
        const chain = resolveChain(tierName);
        const consumed = [];

        for (const node of chain) {
            const res = node.limiter.consume(rawKey, cost);
            if (!res.allowed) {
                // Roll back already-consumed parent buckets so a 429 never leaks parent quota
                for (const prev of consumed) {
                    prev.node.limiter.refund(rawKey, cost, prev.res.resetMs);
                }
                return {
                    ...res,
                    tier: tierName,
                    bindingTier: node.name,
                    refundClientError: () => ({ refundedTiers: [] }),
                };
            }
            consumed.push({ node, res });
        }

        // Report the most-specific (leaf) tier headers per standard API bucket convention
        const leaf = consumed[consumed.length - 1];
        let clientErrorRefunded = false;

        const refundClientError = (statusCode = 400) => {
            if (clientErrorRefunded) return { refundedTiers: [] };
            if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode >= 500 || statusCode === 429) {
                return { refundedTiers: [] };
            }
            clientErrorRefunded = true;
            const refundedTiers = [];
            for (const entry of consumed) {
                if (entry.node.refundOnClientError) {
                    const r = entry.node.limiter.refund(rawKey, cost, entry.res.resetMs);
                    if (r.refunded) refundedTiers.push(entry.node.name);
                }
            }
            return { refundedTiers };
        };

        return {
            ...leaf.res,
            tier: tierName,
            bindingTier: leaf.node.name,
            refundClientError,
        };
    };

    const getTier = (tierName) => tierMap.get(tierName)?.limiter ?? null;

    const clear = () => {
        for (const node of tierMap.values()) {
            node.limiter.clear();
        }
    };

    return {
        consume,
        getTier,
        clear,
        tiers: Array.from(tierMap.keys()),
    };
}

// ---------------------------------------------------------------------------
// Recursive Outbound Secret / Private-Network Scrubber & Stream Timeout Bricks
// ---------------------------------------------------------------------------

const SCRUB_SENSITIVE_FIELD_RE =
    /(?:^|[_-])(?:authorization|bearer|password|passwd|secret|api[_-]?key|token|private[_-]?key|cookie|x-api-key)$|(?:Token|Secret|Password|ApiKey|PrivateKey)$/i;

const SCRUB_BEARER_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SCRUB_PEM_BLOCK_RE =
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const SCRUB_PREFIXED_SECRET_RE =
    /\b(?:sofa-(?:admin|ext)-[A-Za-z0-9_-]{6,}|sf-rpt-[A-Za-z0-9_-]{6,}|hdb_[A-Za-z0-9_-]{4,}|ak_[A-Za-z0-9_-]{8,}|ck_[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|xi-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const SCRUB_URL_CREDENTIALS_RE = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g;

const SCRUB_INTERNAL_HOST_PATTERN =
    '(?:localhost(?:\\.localdomain)?|\\[::1\\]|\\[(?:fd7a:115c:a1e0|f[cd][0-9a-f]{2}|fe80):[^\\]]*\\]|127(?:\\.\\d{1,3}){3}|0\\.0\\.0\\.0|10(?:\\.\\d{1,3}){3}|192\\.168(?:\\.\\d{1,3}){2}|172\\.(?:1[6-9]|2\\d|3[01])(?:\\.\\d{1,3}){2}|169\\.254(?:\\.\\d{1,3}){2}|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])(?:\\.\\d{1,3}){2})';

const SCRUB_INTERNAL_URL_RE = new RegExp(
    `\\bhttps?:\\/\\/${SCRUB_INTERNAL_HOST_PATTERN}(?::\\d{1,5})?(?:\\/[^\\s"'<>\\]),]*)?`,
    'gi'
);
const SCRUB_INTERNAL_HOST_PORT_RE = new RegExp(
    `(?:\\b(?:localhost(?:\\.localdomain)?|127(?:\\.\\d{1,3}){3}|0\\.0\\.0\\.0|10(?:\\.\\d{1,3}){3}|192\\.168(?:\\.\\d{1,3}){2}|172\\.(?:1[6-9]|2\\d|3[01])(?:\\.\\d{1,3}){2}|169\\.254(?:\\.\\d{1,3}){2}|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])(?:\\.\\d{1,3}){2})(?::\\d{1,5})?\\b|\\[(?:::1|(?:fd7a:115c:a1e0|f[cd][0-9a-f]{2}|fe80):[^\\]]*)\\](?::\\d{1,5})?|(?<![0-9a-fA-F:])::1(?![0-9a-fA-F:]))`,
    'gi'
);
const SCRUB_PRIVATE_IPV6_BARE_RE =
    /(?<![0-9a-fA-F:])(?:fd7a:115c:a1e0:(?:[0-9a-fA-F:]*[0-9a-fA-F]\b|:*)|(?:f[cd][0-9a-f]{2}|fe80):(?:[0-9a-f]{0,4}:){2,6}[0-9a-f]{1,4}\b)/gi;

const SCRUB_LOCAL_FS_PATH_RE = new RegExp(
    `(?<![A-Za-z0-9._-])\\/(?:(?:${'ho' + 'me'}|Users)\\/[A-Za-z0-9._-]+(?:\\/[^\\s"'\`<>:;,)]*)?|${'m' + 'nt'}\\/[A-Za-z0-9._-]+(?:\\/[^\\s"'\`<>:;,)]*)?|(?:private\\/tmp|var\\/folders|root)(?:\\/[^\\s"'\`<>:;,)]*)?)`,
    'g'
);
const SCRUB_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export const DEFAULT_SCRUB_MARKERS = Object.freeze({
    token: '[REDACTED_TOKEN]',
    secret: '[REDACTED_SECRET]',
    credentials: '[REDACTED_CREDENTIALS]',
    privateUrl: '[REDACTED_INTERNAL_URL]',
    privateHost: '[REDACTED_INTERNAL_HOST]',
    localPath: '[REDACTED_LOCAL_PATH]',
    email: '[REDACTED_EMAIL]',
    circular: '[REDACTED_CYCLE]',
    maxDepth: '[REDACTED_DEPTH]',
});

/**
 * Scrub a single string for Bearer/Basic tokens, API keys/PATs/JWTs/PEM blocks, embedded URL
 * credentials, loopback/RFC1918/Tailscale/ULA/link-local hosts, local filesystem user/mount paths,
 * and optionally email addresses (`INV-LEGO-13`, `INV-LEGO-26`).
 *
 * @param {unknown} raw - Raw input text
 * @param {object} [options={}] - Redaction customization options
 * @param {boolean} [options.redactEmails=true] - Whether to redact email addresses
 * @param {boolean} [options.redactPaths=true] - Whether to redact `/home/*`, `/Users/*`, `/mnt/*`, `/root/*` paths
 * @param {boolean} [options.redactPrivateNetwork=true] - Whether to redact loopback, RFC1918, Tailscale CGNAT, and IPv6 ULA/link-local hosts
 * @param {Partial<typeof DEFAULT_SCRUB_MARKERS>} [options.markers] - Optional replacement marker overrides
 * @returns {string}
 */
export function scrubSensitiveText(raw, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const markers =
        opts.markers && typeof opts.markers === 'object'
            ? { ...DEFAULT_SCRUB_MARKERS, ...opts.markers }
            : DEFAULT_SCRUB_MARKERS;
    const redactEmails = opts.redactEmails !== false;
    const redactPaths = opts.redactPaths !== false;
    const redactPrivateNetwork = opts.redactPrivateNetwork !== false;

    let out = String(raw ?? '')
        .replace(SCRUB_PEM_BLOCK_RE, markers.secret)
        .replace(SCRUB_BEARER_BASIC_RE, `$1 ${markers.token}`)
        .replace(SCRUB_PREFIXED_SECRET_RE, markers.secret)
        .replace(SCRUB_URL_CREDENTIALS_RE, `$1${markers.credentials}@`);

    if (redactPrivateNetwork) {
        out = out
            .replace(SCRUB_INTERNAL_URL_RE, markers.privateUrl)
            .replace(SCRUB_INTERNAL_HOST_PORT_RE, markers.privateHost)
            .replace(SCRUB_PRIVATE_IPV6_BARE_RE, markers.privateHost);
    }

    if (redactPaths) {
        out = out.replace(SCRUB_LOCAL_FS_PATH_RE, markers.localPath);
    }

    if (redactEmails) {
        out = out.replace(SCRUB_EMAIL_RE, markers.email);
    }

    return out;
}

/**
 * Recursively scrub strings, arrays, `Error` instances (stripping stack traces), `URL` objects,
 * and plain objects with `WeakSet` cycle detection, prototype-pollution key filtering, sensitive
 * key-name value redaction, and a bounded recursion depth (`maxDepth`, default `24`).
 *
 * @param {unknown} value - Arbitrary payload to scrub
 * @param {object} [options={}] - Redaction & traversal options
 * @param {number} [options.maxDepth=24] - Maximum object/array recursion depth (`>= 1`)
 * @param {boolean} [options.redactSensitiveKeys=true] - Redact non-empty string values on keys matching `token`, `secret`, `password`, `apiKey`, `authorization`, `cookie`, etc.
 * @param {boolean} [options.redactEmails=true] - Redact email addresses inside strings
 * @param {boolean} [options.redactPaths=true] - Redact host user/mount filesystem paths inside strings
 * @param {boolean} [options.redactPrivateNetwork=true] - Redact private/loopback/Tailscale/ULA hosts inside strings
 * @param {Partial<typeof DEFAULT_SCRUB_MARKERS>} [options.markers] - Optional replacement marker overrides
 * @returns {unknown}
 */
export function scrubSensitiveData(value, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const markers =
        opts.markers && typeof opts.markers === 'object'
            ? { ...DEFAULT_SCRUB_MARKERS, ...opts.markers }
            : DEFAULT_SCRUB_MARKERS;
    const maxDepth = sanitizePositiveInt(opts.maxDepth, 24, 1);
    const redactSensitiveKeys = opts.redactSensitiveKeys !== false;
    const textOpts = {
        redactEmails: opts.redactEmails !== false,
        redactPaths: opts.redactPaths !== false,
        redactPrivateNetwork: opts.redactPrivateNetwork !== false,
        markers,
    };
    const ancestors = new WeakSet();

    const visit = (current, depth) => {
        if (typeof current === 'string') {
            return scrubSensitiveText(current, textOpts);
        }
        if (current === null || current === undefined || typeof current !== 'object') {
            return current;
        }
        if (current instanceof Error) {
            return {
                name: scrubSensitiveText(String(current.name || 'Error'), textOpts),
                message: scrubSensitiveText(String(current.message || ''), textOpts),
                ...(typeof /** @type {any} */ (current).code === 'string'
                    ? { code: scrubSensitiveText(/** @type {any} */ (current).code, textOpts) }
                    : {}),
            };
        }
        if (current instanceof URL) {
            return scrubSensitiveText(current.toString(), textOpts);
        }
        if (ancestors.has(current)) {
            return markers.circular;
        }
        if (depth > maxDepth) {
            return markers.maxDepth;
        }

        if (Array.isArray(current)) {
            ancestors.add(current);
            try {
                return current.map((item) => visit(item, depth + 1));
            } finally {
                ancestors.delete(current);
            }
        }

        const proto = Object.getPrototypeOf(current);
        if (proto === null || proto === Object.prototype) {
            ancestors.add(current);
            try {
                const out = {};
                for (const [key, val] of Object.entries(current)) {
                    if (FORBIDDEN_HEADER_KEYS.has(key)) continue;
                    const safeKey = scrubSensitiveText(key, textOpts);
                    if (FORBIDDEN_HEADER_KEYS.has(safeKey)) continue;
                    if (
                        redactSensitiveKeys &&
                        SCRUB_SENSITIVE_FIELD_RE.test(key) &&
                        typeof val === 'string' &&
                        val.trim().length > 0
                    ) {
                        out[safeKey] = markers.secret;
                    } else {
                        out[safeKey] = visit(val, depth + 1);
                    }
                }
                return out;
            } finally {
                ancestors.delete(current);
            }
        }

        return current;
    };

    return visit(value, 0);
}

export { scrubSensitiveData as scrubPrivateNetworkStrings };

/**
 * Unwrap a standard `Response` or a `safeFetch` envelope (`{ data: { response } }`).
 *
 * @param {any} candidate - `Response` or `safeFetch` result envelope
 * @returns {Response|null}
 */
function resolveReadableResponseTarget(candidate) {
    if (!candidate || typeof candidate !== 'object') {
        return null;
    }
    if (typeof candidate.text === 'function' || typeof candidate.json === 'function') {
        return candidate;
    }
    const nested = candidate.data?.response ?? candidate.response ?? null;
    if (nested && (typeof nested.text === 'function' || typeof nested.json === 'function')) {
        return nested;
    }
    return null;
}

/**
 * Read a `Response` (or `safeFetch` envelope) body as UTF-8 text under a strict post-header
 * timeout (`BODY_READ_TIMEOUT`) so stalled TCP streams cancel cleanly and never hang callers.
 *
 * @param {Response|{data?: {response?: Response}, response?: Response}} res - Fetch `Response` or `safeFetch` envelope
 * @param {number} [timeoutMs=5000] - Maximum body read duration in milliseconds (`>= 1`)
 * @returns {Promise<string>}
 */
export async function readTextWithTimeout(res, timeoutMs = 5_000) {
    const response = resolveReadableResponseTarget(res);
    if (!response) {
        const invalidErr = new TypeError('Invalid response object passed to readTextWithTimeout.');
        /** @type {any} */ (invalidErr).code = 'INVALID_RESPONSE_TARGET';
        throw invalidErr;
    }

    const boundedMs = sanitizePositiveInt(timeoutMs, 5_000, 1);

    if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        const chunks = [];
        let timer = null;
        let timedOut = false;

        try {
            const timeoutPromise = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    const err = new Error(`Response text stream timed out after ${boundedMs}ms.`);
                    /** @type {any} */ (err).code = 'BODY_READ_TIMEOUT';
                    reader.cancel(err).catch(() => {});
                    reject(err);
                }, boundedMs);
            });

            const readLoop = (async () => {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        chunks.push(decoder.decode(value, { stream: true }));
                    }
                }
                chunks.push(decoder.decode());
                return chunks.join('');
            })();

            return await Promise.race([readLoop, timeoutPromise]);
        } catch (err) {
            if (!timedOut) {
                await reader.cancel(err).catch(() => {});
            }
            throw err;
        } finally {
            if (timer !== null) {
                clearTimeout(timer);
            }
            try {
                reader.releaseLock();
            } catch {
                // Ignore if reader lock is still cancelling
            }
        }
    }

    if (typeof response.text !== 'function') {
        const invalidErr = new TypeError('Invalid response object passed to readTextWithTimeout.');
        /** @type {any} */ (invalidErr).code = 'INVALID_RESPONSE_TARGET';
        throw invalidErr;
    }

    let timer = null;
    try {
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const err = new Error(`Response text stream timed out after ${boundedMs}ms.`);
                /** @type {any} */ (err).code = 'BODY_READ_TIMEOUT';
                reject(err);
            }, boundedMs);
        });
        return await Promise.race([response.text(), timeoutPromise]);
    } catch (err) {
        response.body?.cancel?.().catch?.(() => {});
        throw err;
    } finally {
        if (timer !== null) {
            clearTimeout(timer);
        }
    }
}

/**
 * Parse a `Response` (or `safeFetch` envelope) JSON body under a strict post-header timeout
 * (`BODY_READ_TIMEOUT`), cancelling stalled streams cleanly on timeout or invalid JSON.
 *
 * @param {Response|{data?: {response?: Response}, response?: Response}} res - Fetch `Response` or `safeFetch` envelope
 * @param {number} [timeoutMs=5000] - Maximum body read duration in milliseconds (`>= 1`)
 * @returns {Promise<any>}
 */
export async function readJsonWithTimeout(res, timeoutMs = 5_000) {
    const response = resolveReadableResponseTarget(res);
    if (!response) {
        const invalidErr = new TypeError('Invalid response object passed to readJsonWithTimeout.');
        /** @type {any} */ (invalidErr).code = 'INVALID_RESPONSE_TARGET';
        throw invalidErr;
    }
    if (typeof response.text === 'function') {
        const rawText = await readTextWithTimeout(response, timeoutMs);
        const trimmed = rawText.trim();
        return trimmed ? JSON.parse(trimmed) : null;
    }
    const boundedMs = sanitizePositiveInt(timeoutMs, 5_000, 1);
    let timer = null;
    try {
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const err = new Error(`Response JSON stream timed out after ${boundedMs}ms.`);
                /** @type {any} */ (err).code = 'BODY_READ_TIMEOUT';
                reject(err);
            }, boundedMs);
        });
        return await Promise.race([response.json(), timeoutPromise]);
    } catch (err) {
        response.body?.cancel?.().catch?.(() => {});
        throw err;
    } finally {
        if (timer !== null) {
            clearTimeout(timer);
        }
    }
}

// ============================================================================
// Harvested QM Security Primitives: Multi-Encoding Secret Masking,
// Zero-Dependency HMAC Capability Tokens & Privacy-Preserving Attribution
// ============================================================================

/**
 * Default non-secret environment variable keys skipped by `createSecretValueMasker`
 * and `extractSecretEnv` so benign runtime flags are never redacted.
 */
export const DEFAULT_NON_SECRET_ENV_KEYS = Object.freeze(
    new Set([
        'PATH',
        'HOME',
        'USER',
        'SHELL',
        'PWD',
        'OLDPWD',
        'LANG',
        'LC_ALL',
        'TERM',
        'TZ',
        'NODE_ENV',
        'HOSTNAME',
        'AGENT_API_URL',
        'MODEL_GATEWAY_URL',
        'AWS_REGION',
        'AWS_DEFAULT_REGION',
        'PYTHONUNBUFFERED',
        'NO_PROXY',
        'no_proxy',
        'NODE_USE_ENV_PROXY',
        'GIT_HTTP_PROXY_AUTHMETHOD',
    ])
);

const DEFAULT_MIN_MASKABLE_LENGTH = 8;

function normalizeNonSecretSet(customKeys) {
    if (customKeys === null) return new Set();
    if (
        customKeys &&
        typeof customKeys !== 'string' &&
        typeof /** @type {any} */ (customKeys)[Symbol.iterator] === 'function'
    ) {
        return new Set([...DEFAULT_NON_SECRET_ENV_KEYS, ...customKeys].map((k) => String(k)));
    }
    return DEFAULT_NON_SECRET_ENV_KEYS;
}

/**
 * Extract secret-bearing entries from an environment map while stripping known
 * non-secret runtime variables and honoring explicit `{ key, value, secret }` descriptors.
 *
 * @param {Record<string, unknown>|Map<string, unknown>|null|undefined} env
 * @param {Array<{ key: string, value: string, secret?: boolean }>} [fields=[]]
 * @param {{ nonSecretKeys?: Iterable<string>|null }} [options={}]
 * @returns {Record<string, string>}
 */
export function extractSecretEnv(env, fields = [], options = {}) {
    const nonSecrets = normalizeNonSecretSet(options?.nonSecretKeys);
    /** @type {Record<string, string>} */
    const rawMap = {};
    if (env instanceof Map) {
        for (const [k, v] of env.entries()) {
            if (typeof v === 'string') rawMap[String(k)] = v;
        }
    } else if (env && typeof env === 'object') {
        for (const [k, v] of Object.entries(env)) {
            if (typeof v === 'string') rawMap[k] = v;
        }
    }

    /** @type {Record<string, string>} */
    const secrets = {};
    for (const [k, v] of Object.entries(rawMap)) {
        if (!nonSecrets.has(k)) {
            secrets[k] = v;
        }
    }

    if (Array.isArray(fields)) {
        const injected = fields.filter(
            (f) => f && typeof f.key === 'string' && typeof f.value === 'string' && rawMap[f.key] === f.value
        );
        for (const field of injected) {
            if (field.secret === false) {
                delete secrets[field.key];
            }
        }
        for (const field of injected) {
            if (field.secret !== false) {
                secrets[field.key] = field.value;
            }
        }
    }

    return secrets;
}

/**
 * Build a zero-regex, longest-first secret value masker covering raw UTF-8,
 * URI-encoded, form-encoded (`+`), unpadded `base64`, and unpadded `base64url`
 * variants of every injected secret.
 *
 * Accepts either a `{ KEY: value }` env map, a `Map<string, string>`, a single secret
 * string, or an iterable of raw secret strings.
 *
 * @param {Record<string, unknown>|Map<string, unknown>|Iterable<string>|string|null|undefined} envOrValues
 * @param {object} [options={}]
 * @param {number} [options.minLength=8] - Minimum secret length eligible for masking
 * @param {Iterable<string>|null} [options.nonSecretKeys] - Extra non-secret env keys to ignore
 * @param {string} [options.anonymousLabel='credential'] - Label used for nameless secret lists
 * @returns {(text: unknown) => string}
 */
export function createSecretValueMasker(envOrValues, options = {}) {
    const minLength =
        typeof options?.minLength === 'number' && Number.isInteger(options.minLength) && options.minLength >= 1
            ? options.minLength
            : DEFAULT_MIN_MASKABLE_LENGTH;
    const nonSecrets = normalizeNonSecretSet(options?.nonSecretKeys);
    const anonLabel =
        typeof options?.anonymousLabel === 'string' && options.anonymousLabel.trim()
            ? options.anonymousLabel.trim()
            : 'credential';

    /** @type {Array<{ key: string, value: string }>} */
    const pairs = [];
    if (typeof envOrValues === 'string') {
        if (envOrValues.length >= minLength) {
            pairs.push({ key: anonLabel, value: envOrValues });
        }
    } else if (envOrValues instanceof Map) {
        for (const [k, v] of envOrValues.entries()) {
            const key = String(k);
            if (!nonSecrets.has(key) && typeof v === 'string' && v.length >= minLength) {
                pairs.push({ key, value: v });
            }
        }
    } else if (envOrValues && typeof envOrValues[Symbol.iterator] === 'function') {
        for (const v of envOrValues) {
            if (typeof v === 'string' && v.length >= minLength) {
                pairs.push({ key: anonLabel, value: v });
            }
        }
    } else if (envOrValues && typeof envOrValues === 'object') {
        for (const [key, v] of Object.entries(envOrValues)) {
            if (!nonSecrets.has(key) && typeof v === 'string' && v.length >= minLength) {
                pairs.push({ key, value: v });
            }
        }
    }

    const sanitizeLabel = (raw) => {
        const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^_+|_+$/g, '');
        return cleaned || 'credential';
    };

    /** @type {Map<string, string>} */
    const variantMap = new Map();
    const registerVariant = (needle, label) => {
        if (typeof needle === 'string' && needle.length >= minLength && !variantMap.has(needle)) {
            variantMap.set(needle, label);
        }
    };

    for (const { key, value } of pairs) {
        const safeLabel = sanitizeLabel(key);
        registerVariant(value, safeLabel);
        const uri = encodeURIComponent(value);
        if (uri !== value) {
            registerVariant(uri, safeLabel);
        }
        const formEncoded = new URLSearchParams([['', value]]).toString().slice(1);
        if (formEncoded !== value) {
            registerVariant(formEncoded, safeLabel);
        }
        const jsonEscaped = JSON.stringify(value).slice(1, -1);
        if (jsonEscaped !== value) {
            registerVariant(jsonEscaped, safeLabel);
        }
        const buf = Buffer.from(value, 'utf8');
        const b64 = buf.toString('base64').replace(/=+$/, '');
        const b64url = buf.toString('base64url');
        registerVariant(b64, safeLabel);
        registerVariant(b64url, safeLabel);
    }

    if (variantMap.size === 0) {
        return (text) => (text === null || text === undefined ? '' : String(text));
    }

    const variants = [...variantMap.entries()]
        .map(([needle, label]) => ({ needle, label }))
        .sort((a, b) => b.needle.length - a.needle.length);

    return function maskSecretText(text) {
        if (text === null || text === undefined) return '';
        const out = String(text);
        if (out.length < minLength) return out;

        // Single-pass interval scan with overlapping-span merging so emitted <redacted:...>
        // tags are never re-scanned and overlapping secrets never leak unmasked tails
        /** @type {Array<{ start: number, end: number, label: string }>} */
        const matches = [];
        for (const { needle, label } of variants) {
            let idx = out.indexOf(needle);
            while (idx !== -1) {
                matches.push({ start: idx, end: idx + needle.length, label });
                idx = out.indexOf(needle, idx + 1);
            }
        }
        if (matches.length === 0) return out;

        matches.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
        /** @type {Array<{ start: number, end: number, labels: string[] }>} */
        const merged = [];
        for (const m of matches) {
            const last = merged[merged.length - 1];
            if (!last || m.start >= last.end) {
                merged.push({ start: m.start, end: m.end, labels: [m.label] });
            } else {
                if (m.end > last.end) {
                    last.end = m.end;
                    if (!last.labels.includes(m.label)) last.labels.push(m.label);
                }
            }
        }

        const parts = [];
        let cursor = 0;
        for (const span of merged) {
            if (span.start > cursor) parts.push(out.slice(cursor, span.start));
            parts.push(`<redacted:${span.labels.join('+')}>`);
            cursor = span.end;
        }
        if (cursor < out.length) parts.push(out.slice(cursor));
        return parts.join('');
    };
}

/**
 * Execution error wrapper that scrubs `message`, `stack`, `name`, and string `code`
 * through a secret masker (including cross-realm Error-like objects).
 */
export class MaskedExecutionError extends Error {
    /**
     * @param {unknown} original - Underlying error or thrown value
     * @param {(text: unknown) => string} mask - Secret masker function
     * @param {string} [message] - Optional override message (also masked)
     */
    constructor(original, mask, message) {
        const applyMask = typeof mask === 'function' ? mask : (t) => String(t ?? '');
        const isObj = original !== null && typeof original === 'object';
        const origMsg = isObj && typeof /** @type {any} */ (original).message === 'string'
            ? /** @type {any} */ (original).message
            : null;
        const rawMessage =
            message !== undefined
                ? String(message)
                : origMsg !== null
                    ? origMsg
                    : String(original ?? 'Execution failed');
        super(applyMask(rawMessage));
        const origName = isObj && typeof /** @type {any} */ (original).name === 'string' && /** @type {any} */ (original).name
            ? /** @type {any} */ (original).name
            : 'Error';
        this.name = applyMask(origName);
        const rawCode = isObj && 'code' in /** @type {any} */ (original) ? /** @type {any} */ (original).code : undefined;
        this.code = typeof rawCode === 'string' ? applyMask(rawCode) : rawCode;
        const origStack = isObj && typeof /** @type {any} */ (original).stack === 'string'
            ? /** @type {any} */ (original).stack
            : null;
        if (origStack !== null) {
            this.stack = applyMask(origStack);
        } else if (typeof this.stack === 'string') {
            this.stack = applyMask(this.stack);
        }
    }
}

/**
 * Actions that are strictly portal-only (human-interactive UI) and physically forbidden
 * inside agent-minted capability tokens to prevent prompt-injected privilege escalation.
 */
export const PORTAL_ONLY_ACTIONS = Object.freeze(
    new Set(['admin_grant', 'impersonate', 'approve_command'])
);

/**
 * Canonical model/proxy attribution purposes for spend and telemetry accounting.
 */
export const MODEL_ATTRIBUTION_PURPOSES = Object.freeze(
    new Set([
        'turn',
        'detect',
        'compaction',
        'title',
        'judge',
        'ambient_judge',
        'approval_summary',
        'security_screen',
        'memory_capture',
        'memory_classification',
        'embedding',
        'decision',
        'browser',
        'probe',
        'sandbox',
    ])
);

const CAPABILITY_MAX_CLAIMS_BYTES = 1024 * 1024; // 1 MiB hard cap
const CAPABILITY_COMPRESS_THRESHOLD_BYTES = 4096;
const CAPABILITY_MAX_TOKEN_BYTES = 1536 * 1024; // 1.5 MiB envelope cap
const CAPABILITY_TOKEN_TYP = 'krusch-cap+jwt';
const STRICT_BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ATTRIBUTION_HEADER_VALUE_RE = /^[\x21-\x7e]{1,256}$/;
const RESERVED_ATTRIBUTION_HEADERS = Object.freeze(
    new Set([
        'x-actor-hash',
        'x-scope-hash',
        'x-scope-id',
        'x-session-id',
        'x-origin',
        'x-purpose',
        'x-qm-actor',
        'x-qm-scope',
        'x-qm-session-id',
        'x-qm-origin',
        'x-qm-purpose',
    ])
);

function deriveCapabilitySigningKey(secret) {
    return crypto.createHmac('sha256', secret).update('krusch-capability-token:v1').digest();
}

function decodeBase64UrlStrict(encoded) {
    if (
        typeof encoded !== 'string' ||
        encoded.length === 0 ||
        encoded.length % 4 === 1 ||
        !STRICT_BASE64URL_RE.test(encoded)
    ) {
        return null;
    }
    const buf = Buffer.from(encoded, 'base64url');
    if (buf.toString('base64url') !== encoded) {
        return null;
    }
    return buf;
}

/**
 * Derive a deterministic 8-character base64url key identifier (`kid`) from a signing secret
 * without exposing raw secret bytes.
 *
 * @param {string} secret
 * @returns {string}
 */
export function deriveSigningKeyId(secret) {
    if (typeof secret !== 'string' || secret.length === 0) {
        throw new TypeError('deriveSigningKeyId requires a non-empty secret string.');
    }
    return crypto
        .createHmac('sha256', secret)
        .update('krusch-signing-key-id')
        .digest('base64url')
        .slice(0, 8);
}

function constantTimeBufferEqual(a, b) {
    if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length === 0 || a.length !== b.length) {
        return false;
    }
    return crypto.timingSafeEqual(a, b);
}

/**
 * Narrow capability claims once at token-mint time:
 * - Whenever `internalAudience !== true`, strips any truthy `personAuthority` (`false`).
 * - Rejects non-array `actions`/`capabilities` fail-closed, validates string entries,
 *   strips any case-insensitive `PORTAL_ONLY_ACTIONS`, and canonicalizes trimmed entries.
 * Never mutates the caller's object.
 *
 * @param {Record<string, any>} claims
 * @returns {{ claims: Record<string, any>, strippedPortalActions: string[], authorityNarrowed: boolean }}
 */
export function narrowCapabilityAuthority(claims) {
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
        throw new TypeError('narrowCapabilityAuthority requires a claims object.');
    }
    const copy = { ...claims };
    let authorityNarrowed = false;
    /** @type {string[]} */
    const strippedPortalActions = [];

    if (copy.internalAudience !== true && Boolean(copy.personAuthority)) {
        copy.personAuthority = false;
        authorityNarrowed = true;
    }

    for (const field of ['actions', 'capabilities']) {
        if (copy[field] === undefined || copy[field] === null) continue;
        if (!Array.isArray(copy[field])) {
            throw new TypeError(`Capability claim "${field}" must be an array of strings.`);
        }
        const kept = [];
        for (const entry of copy[field]) {
            if (typeof entry !== 'string') {
                throw new TypeError(`Capability claim "${field}" entries must be strings.`);
            }
            const name = entry.trim();
            if (!name) continue;
            if (PORTAL_ONLY_ACTIONS.has(name.toLowerCase())) {
                strippedPortalActions.push(name.toLowerCase());
            } else {
                kept.push(name);
            }
        }
        copy[field] = kept;
    }

    return {
        claims: copy,
        strippedPortalActions: [...new Set(strippedPortalActions)],
        authorityNarrowed,
    };
}

/**
 * Mint a compact, zero-dependency HS256 capability token with domain-separated HMAC subkey,
 * explicit `typ: 'krusch-cap+jwt'`, key-ID (`kid`) header, optional raw-DEFLATE compression
 * above threshold, audience-narrowed authority, and fail-closed portal-only action rejection.
 *
 * @param {Record<string, any>} claims
 * @param {string} secret
 * @param {object} [options={}]
 * @returns {string} Compact `header.payload.signature` token
 */
export function mintCapabilityToken(claims, secret, options = {}) {
    if (typeof secret !== 'string' || secret.length === 0) {
        throw new TypeError('mintCapabilityToken requires a non-empty secret.');
    }
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
        throw new TypeError('mintCapabilityToken requires a claims object.');
    }

    const rejectPortalOnly = options?.rejectPortalOnlyActions !== false;
    const { claims: narrowed, strippedPortalActions } = narrowCapabilityAuthority(claims);
    if (rejectPortalOnly && strippedPortalActions.length > 0) {
        const err = new Error(
            `Portal-only actions cannot be granted in a capability token: ${strippedPortalActions.join(', ')}`
        );
        /** @type {any} */ (err).code = 'PORTAL_ONLY_ACTION_FORBIDDEN';
        throw err;
    }

    let nowMs = Date.now();
    if (options?.nowMs !== undefined) {
        if (typeof options.nowMs !== 'number' || !Number.isFinite(options.nowMs) || options.nowMs < 0) {
            throw new TypeError('Capability token nowMs must be a non-negative finite number.');
        }
        nowMs = options.nowMs;
    }
    const allowNonExpiring = options?.allowNonExpiring === true;
    let ttlMs = 3_600_000;
    if (options?.ttlMs !== undefined) {
        if (typeof options.ttlMs !== 'number' || !Number.isFinite(options.ttlMs) || options.ttlMs < 0) {
            throw new RangeError('Capability token ttlMs must be a non-negative finite number.');
        }
        ttlMs = options.ttlMs;
    }

    let exp = narrowed.exp;
    if (exp === undefined || exp === null) {
        if (ttlMs === 0) {
            if (!allowNonExpiring) {
                throw new Error('Non-expiring capability tokens require allowNonExpiring: true.');
            }
            exp = 0;
        } else {
            exp = Math.floor((nowMs + ttlMs) / 1000);
        }
    } else if (typeof exp !== 'number' || !Number.isFinite(exp) || exp < 0) {
        throw new TypeError('Capability token exp must be a non-negative finite number.');
    } else if (exp === 0 && !allowNonExpiring) {
        throw new Error('Non-expiring capability tokens (exp: 0) require allowNonExpiring: true.');
    }

    if (narrowed.nbf !== undefined && narrowed.nbf !== null) {
        if (typeof narrowed.nbf !== 'number' || !Number.isFinite(narrowed.nbf) || narrowed.nbf < 0) {
            throw new TypeError('Capability token nbf must be a non-negative finite number.');
        }
    }

    const payloadObj = {
        ...narrowed,
        iat: narrowed.iat ?? Math.floor(nowMs / 1000),
        exp,
    };

    const maxClaimsBytes =
        typeof options?.maxClaimsBytes === 'number' && options.maxClaimsBytes > 0
            ? Math.min(CAPABILITY_MAX_CLAIMS_BYTES, Math.floor(options.maxClaimsBytes))
            : CAPABILITY_MAX_CLAIMS_BYTES;

    const rawBytes = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    if (rawBytes.length > maxClaimsBytes) {
        const err = new Error(`Capability claims (${rawBytes.length} bytes) exceed ${maxClaimsBytes}-byte limit.`);
        /** @type {any} */ (err).code = 'CAPABILITY_CLAIMS_TOO_LARGE';
        throw err;
    }

    const compressThreshold =
        typeof options?.compressThresholdBytes === 'number' && options.compressThresholdBytes >= 0
            ? Math.floor(options.compressThresholdBytes)
            : CAPABILITY_COMPRESS_THRESHOLD_BYTES;
    const shouldCompress = options?.compress === true && rawBytes.length > compressThreshold;

    const header = {
        alg: 'HS256',
        typ: CAPABILITY_TOKEN_TYP,
        kid: deriveSigningKeyId(secret),
        ...(shouldCompress ? { zip: 'DEF' } : {}),
    };

    const bodyBytes = shouldCompress ? zlib.deflateRawSync(rawBytes) : rawBytes;
    const headerB64 = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
    const payloadB64 = bodyBytes.toString('base64url');
    const signingInput = `${headerB64}.${payloadB64}`;
    const signingKey = deriveCapabilitySigningKey(secret);
    const sigB64 = crypto.createHmac('sha256', signingKey).update(signingInput).digest('base64url');
    return `${signingInput}.${sigB64}`;
}

/**
 * Verify a compact HS256 capability token fail-closed:
 * - Enforces canonical base64url on all 3 segments (zero signature malleability)
 * - Enforces `typ === 'krusch-cap+jwt'` and domain-separated HMAC subkey (no JWT confusion)
 * - Evaluates all rotated candidate secrets in constant time without early exit
 * - Verifies HMAC-SHA256 **before** inflating compressed payloads (zip-bomb immune)
 * - Enforces `exp`, `nbf`, `expectedAudience` (including empty string), `personAuthority`,
 *   and portal-only action walls without throwing on untrusted inputs
 *
 * @param {unknown} token
 * @param {string|string[]} secretOrSecrets
 * @param {object} [options={}]
 * @returns {{ ok: boolean, claims: Record<string, any>|null, kid: string|null, compressed: boolean, error: string|null }}
 */
export function verifyCapabilityToken(token, secretOrSecrets, options = {}) {
    const fail = (error, kid = null, compressed = false) => ({
        ok: false,
        claims: null,
        kid,
        compressed,
        error,
    });

    if (typeof token !== 'string' || token.length === 0 || token.length > CAPABILITY_MAX_TOKEN_BYTES) {
        return fail('INVALID_TOKEN_FORMAT');
    }
    if (/[\s\x00]/.test(token)) {
        return fail('INVALID_TOKEN_FORMAT');
    }

    let rawSecretList = [];
    if (typeof secretOrSecrets === 'string') {
        rawSecretList = [secretOrSecrets];
    } else if (Array.isArray(secretOrSecrets)) {
        rawSecretList = secretOrSecrets;
    } else {
        return fail('MISSING_VERIFY_SECRET');
    }
    const secrets = rawSecretList.filter((s) => typeof s === 'string' && s.length > 0);
    if (secrets.length === 0) {
        return fail('MISSING_VERIFY_SECRET');
    }

    if (options?.nowMs !== undefined && (typeof options.nowMs !== 'number' || !Number.isFinite(options.nowMs) || options.nowMs < 0)) {
        return fail('INVALID_CLOCK_OPTIONS');
    }
    if (
        options?.clockSkewSeconds !== undefined &&
        (typeof options.clockSkewSeconds !== 'number' || !Number.isFinite(options.clockSkewSeconds) || options.clockSkewSeconds < 0)
    ) {
        return fail('INVALID_CLOCK_OPTIONS');
    }

    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        return fail('INVALID_TOKEN_FORMAT');
    }
    const [headerB64, payloadB64, sigB64] = parts;

    const headerBuf = decodeBase64UrlStrict(headerB64);
    const rawPayload = decodeBase64UrlStrict(payloadB64);
    const receivedSig = decodeBase64UrlStrict(sigB64);
    if (!headerBuf || !rawPayload || !receivedSig) {
        return fail('INVALID_TOKEN_FORMAT');
    }

    let header;
    try {
        header = JSON.parse(headerBuf.toString('utf8'));
    } catch {
        return fail('MALFORMED_HEADER');
    }
    if (!header || typeof header !== 'object' || Array.isArray(header)) {
        return fail('MALFORMED_HEADER');
    }
    if (header.alg !== 'HS256') {
        return fail('UNSUPPORTED_ALGORITHM');
    }
    if (header.typ !== CAPABILITY_TOKEN_TYP) {
        return fail('INVALID_TOKEN_TYPE');
    }
    if (header.zip !== undefined && header.zip !== 'DEF') {
        return fail('UNSUPPORTED_COMPRESSION');
    }

    const kid = typeof header.kid === 'string' && header.kid.length > 0 ? header.kid : null;
    const compressed = header.zip === 'DEF';

    if (receivedSig.length !== 32) {
        return fail('INVALID_SIGNATURE', kid, compressed);
    }

    // Constant-time evaluation across all candidate secrets (no key-slot timing early exit)
    const signingInput = `${headerB64}.${payloadB64}`;
    let matchedBits = 0;
    for (const secret of secrets) {
        const expectedSig = crypto
            .createHmac('sha256', deriveCapabilitySigningKey(secret))
            .update(signingInput)
            .digest();
        matchedBits |= Number(constantTimeBufferEqual(receivedSig, expectedSig));
    }
    if (matchedBits === 0) {
        return fail('INVALID_SIGNATURE', kid, compressed);
    }

    // Authenticate-before-inflate: only decode/decompress after signature is verified
    const maxClaimsBytes =
        typeof options?.maxClaimsBytes === 'number' && Number.isFinite(options.maxClaimsBytes) && options.maxClaimsBytes > 0
            ? Math.min(CAPABILITY_MAX_CLAIMS_BYTES, Math.floor(options.maxClaimsBytes))
            : CAPABILITY_MAX_CLAIMS_BYTES;

    let payloadBytes;
    try {
        if (compressed) {
            const inflated = zlib.inflateRawSync(rawPayload, { maxOutputLength: maxClaimsBytes, info: true });
            if (inflated.engine.bytesWritten !== rawPayload.length) {
                return fail('DECOMPRESS_FAILED', kid, compressed);
            }
            payloadBytes = inflated.buffer;
        } else {
            if (rawPayload.length > maxClaimsBytes) {
                return fail('CLAIMS_TOO_LARGE', kid, compressed);
            }
            payloadBytes = rawPayload;
        }
    } catch (err) {
        const code = err && typeof err === 'object' && 'code' in err ? /** @type {any} */ (err).code : '';
        if (code === 'ERR_BUFFER_TOO_LARGE') {
            return fail('CLAIMS_TOO_LARGE', kid, compressed);
        }
        return fail('DECOMPRESS_FAILED', kid, compressed);
    }

    let claims;
    try {
        claims = JSON.parse(payloadBytes.toString('utf8'));
    } catch {
        return fail('MALFORMED_CLAIMS', kid, compressed);
    }
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
        return fail('MALFORMED_CLAIMS', kid, compressed);
    }

    // Expiry & Not-Before checks
    const allowNonExpiring = options?.allowNonExpiring === true;
    const nowSec = Math.floor((options?.nowMs !== undefined ? options.nowMs : Date.now()) / 1000);
    const skewSec = options?.clockSkewSeconds ?? 0;

    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp < 0) {
        return fail('INVALID_EXPIRY', kid, compressed);
    }
    if (claims.exp === 0) {
        if (!allowNonExpiring) {
            return fail('NON_EXPIRING_FORBIDDEN', kid, compressed);
        }
    } else if (nowSec > claims.exp + skewSec) {
        return fail('TOKEN_EXPIRED', kid, compressed);
    }

    if (claims.nbf !== undefined && claims.nbf !== null) {
        if (typeof claims.nbf !== 'number' || !Number.isFinite(claims.nbf) || claims.nbf < 0) {
            return fail('INVALID_NBF', kid, compressed);
        }
        if (nowSec + skewSec < claims.nbf) {
            return fail('TOKEN_NOT_YET_VALID', kid, compressed);
        }
    }

    // Audience check (fails closed even on empty string expectedAudience)
    if (options?.expectedAudience !== undefined && options?.expectedAudience !== null) {
        const expectedAud = options.expectedAudience;
        if (typeof expectedAud !== 'string' || expectedAud.length === 0) {
            return fail('AUDIENCE_MISMATCH', kid, compressed);
        }
        const aud = claims.aud;
        const audMatches = Array.isArray(aud)
            ? aud.includes(expectedAud)
            : aud === expectedAud;
        if (!audMatches) {
            return fail('AUDIENCE_MISMATCH', kid, compressed);
        }
    }

    // Audience-narrowed personAuthority invariant
    if (claims.internalAudience !== true && Boolean(claims.personAuthority)) {
        return fail('PERSON_AUTHORITY_AUDIENCE_VIOLATION', kid, compressed);
    }

    // Portal-only wall enforcement (rejects non-array shapes and case-insensitive matches)
    if (options?.rejectPortalOnlyActions !== false) {
        for (const field of ['actions', 'capabilities']) {
            if (claims[field] === undefined || claims[field] === null) continue;
            if (!Array.isArray(claims[field])) {
                return fail('INVALID_ACTIONS_SHAPE', kid, compressed);
            }
            for (const action of claims[field]) {
                if (typeof action !== 'string') {
                    return fail('INVALID_ACTIONS_SHAPE', kid, compressed);
                }
                if (PORTAL_ONLY_ACTIONS.has(action.trim().toLowerCase())) {
                    return fail('PORTAL_ONLY_ACTION_FORBIDDEN', kid, compressed);
                }
            }
        }
    }

    return { ok: true, claims, kid, compressed, error: null };
}

/**
 * Compute a domain-separated, privacy-preserving 32-hex-character HMAC-SHA256 hash of a
 * principal/actor ID so downstream model gateways can attribute spend without seeing raw identities.
 *
 * @param {string} principalId
 * @param {string} secret
 * @returns {string}
 */
export function hashAttributionActor(principalId, secret) {
    if (typeof principalId !== 'string' || !principalId.trim()) {
        throw new TypeError('hashAttributionActor requires a non-empty principalId.');
    }
    if (typeof secret !== 'string' || secret.length === 0) {
        throw new TypeError('hashAttributionActor requires a non-empty secret.');
    }
    return crypto
        .createHmac('sha256', secret)
        .update(`krusch-attr-actor:v1:${principalId.trim()}`)
        .digest('hex')
        .slice(0, 32);
}

function hashAttributionScope(scopeId, secret) {
    return crypto
        .createHmac('sha256', secret)
        .update(`krusch-attr-scope:v1:${scopeId.trim()}`)
        .digest('hex')
        .slice(0, 32);
}

function safeAttributionHeaderValue(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!ATTRIBUTION_HEADER_VALUE_RE.test(trimmed)) return null;
    return trimmed;
}

/**
 * Build privacy-preserving model/proxy attribution headers (`x-actor-hash`, `x-scope-hash`,
 * `x-scope-id`, `x-session-id`, `x-origin`, `x-purpose`) for local routers and gateways.
 * - Defaults `context` to active `withModelRequestContext()` when omitted.
 * - Throws if `actorId` or a personal/hashed scope is supplied without a `secret`.
 * - Never emits unhashed plaintext under `x-scope-hash` (unhashed public scopes use `x-scope-id`).
 *
 * @param {object|null|undefined} context
 * @param {string|null|undefined} secret - HMAC key for hashing actor/personal scopes
 * @param {object} [options={}]
 * @returns {Record<string, string>}
 */
export function buildModelAttributionHeaders(context = undefined, secret = null, options = {}) {
    if (typeof options?.apiKeyHeader === 'string' && options.apiKeyHeader.trim()) {
        if (RESERVED_ATTRIBUTION_HEADERS.has(options.apiKeyHeader.trim().toLowerCase())) {
            throw new Error(`apiKeyHeader "${options.apiKeyHeader}" collides with a reserved attribution header.`);
        }
    }

    const effectiveCtx =
        context === undefined || context === null
            ? getModelRequestContext()
            : typeof context === 'object'
                ? context
                : {};

    /** @type {Record<string, string>} */
    const headers = {};
    const hasSecret = typeof secret === 'string' && secret.length > 0;

    const sessionId = safeAttributionHeaderValue(effectiveCtx?.sessionId);
    if (sessionId) headers['x-session-id'] = sessionId;

    if (typeof effectiveCtx?.actorId === 'string' && effectiveCtx.actorId.trim()) {
        if (!hasSecret) {
            throw new Error('Attribution secret is required when actorId is present.');
        }
        headers['x-actor-hash'] = hashAttributionActor(effectiveCtx.actorId, secret);
    }

    if (typeof effectiveCtx?.scopeId === 'string' && effectiveCtx.scopeId.trim()) {
        const rawScope = effectiveCtx.scopeId.trim();
        const isPersonal = rawScope.toLowerCase().startsWith('personal:');
        if (isPersonal || options?.hashAllScopes === true) {
            if (!hasSecret) {
                throw new Error('Attribution secret is required to hash personal or private scopeId.');
            }
            headers['x-scope-hash'] = hashAttributionScope(rawScope, secret);
        } else {
            const safeScope = safeAttributionHeaderValue(rawScope);
            if (safeScope) headers['x-scope-id'] = safeScope;
        }
    }

    const origin = safeAttributionHeaderValue(effectiveCtx?.origin);
    if (origin) headers['x-origin'] = origin;

    if (typeof effectiveCtx?.purpose === 'string' && effectiveCtx.purpose.trim()) {
        const purpose = effectiveCtx.purpose.trim();
        const allowlist = options?.allowedPurposes
            ? new Set([...options.allowedPurposes].map((p) => String(p)))
            : MODEL_ATTRIBUTION_PURPOSES;
        if (allowlist.has(purpose) && ATTRIBUTION_HEADER_VALUE_RE.test(purpose)) {
            headers['x-purpose'] = purpose;
        }
    }

    return headers;
}

const modelRequestContextStorage = new AsyncLocalStorage();

/**
 * Execute `fn` inside an async-propagated model request attribution context.
 *
 * @template T
 * @param {{ sessionId?: string, actorId?: string, scopeId?: string, origin?: string, purpose?: string }} context
 * @param {() => T} fn
 * @returns {T}
 */
export function withModelRequestContext(context, fn) {
    const parent = modelRequestContextStorage.getStore() ?? {};
    const merged = Object.freeze({ ...parent, ...(context && typeof context === 'object' ? context : {}) });
    return modelRequestContextStorage.run(merged, fn);
}

/**
 * Retrieve the active async-propagated model request attribution context (empty object when unset).
 *
 * @returns {{ sessionId?: string, actorId?: string, scopeId?: string, origin?: string, purpose?: string }}
 */
export function getModelRequestContext() {
    return modelRequestContextStorage.getStore() ?? {};
}

const OUTBOUND_IPV4_CANDIDATE_RE = /(?<![A-Za-z0-9]|\d\.)\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)/g;
const OUTBOUND_IPV6_CANDIDATE_RE =
    /(?<![0-9a-z_:])(?:(?:(?:[0-9a-f]{0,4}:){2,7}(?:\d{1,3}\.){3}\d{1,3}(?:%[A-Za-z0-9._-]+)?(?![0-9a-z_]|\.\d))|(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?:%[A-Za-z0-9._-]+)?(?![0-9a-z_]|\.\d))|(?:(?:(?:[0-9a-f]{1,4}:){1,7}:|::)(?=:\d{1,5}(?!\d)))|(?:(?:::1(?!\.\d))|(?:(?:[0-9a-f]{0,4}:){2,8}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:|::))(?:%[A-Za-z0-9._-]+)?(?::\d{1,5}(?![0-9a-z_]|\.\d))?(?![0-9a-z_]|:(?:[0-9a-f]{1,4}(?![0-9a-z_])|:)|\.\d))/gi;
const OUTBOUND_INTERNAL_HOST_RE =
    /(?<![a-z0-9.-])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:local|internal)(?![a-z0-9-]|\.[a-z0-9])/i;
const OUTBOUND_PUBLIC_URL_START_RE = /(?:https?|ftp|wss?|ssh|sftp|mailto):\/\//gi;
const OUTBOUND_LOCAL_PATH_ONLY_RE =
    /(?:file:\/\/[^\s"'`<>/?#]{0,128}|(?<=(?:https?|ftp|wss?|ssh|sftp|scp|rsync|mailto):\/\/[^\s"'`<>/?#]{1,128})|(?<![A-Za-z0-9._/-]))\/(?:(?:home|Users|mnt)\/[A-Za-z0-9._%-]+(?:\/(?:[^\s"'`<>:;,)\].]+|\.(?=[^\s"'`<>:;,)\]]))*)*|etc\/(?:shadow|gshadow|sudoers)(?:-(?![A-Za-z0-9_-])|[._-][A-Za-z0-9._-]+)?(?:\/(?:[^\s"'`<>:;,)\].]+|\.(?=[^\s"'`<>:;,)\]]))*)*(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-]))/gi;
const OUTBOUND_SECRET_TOKEN_RE =
    /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIzaSy[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{12,})\b|-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/;
const OUTBOUND_PEM_PRIVATE_KEY_SCRUB_RE =
    /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----(?:(?!-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----)[\s\S])*?-----END\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----|-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----(?:[ \t]*[\r\n]+(?:(?:Proc-Type|DEK-Info|Encryption-Info|Key-Info):[ \t]*[A-Za-z0-9,._-]+[ \t]*|[A-Za-z0-9+/=]{8,}[ \t]*|[ \t]*(?=\r?\n)))*/g;
const OUTBOUND_AUTH_CREDENTIAL_RE =
    /(?:\b[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn][ \t]*:[ \t]*(?:[Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])[ \t]+[A-Za-z0-9._~+/=-]{6,}|\b[Bb][Ee][Aa][Rr][Ee][Rr][ \t]+(?=[A-Za-z0-9._~+/=-]{12,})(?=[A-Za-z0-9._~+/=-]*(?:[0-9_~+/=-]|[a-z][A-Z]|[A-Z]{2,}[a-z]))[A-Za-z0-9._~+/=-]+(?<![.,;:!?)])|\b[Bb][Aa][Ss][Ii][Cc][ \t]+(?!(?:[A-Za-z][a-z]+)(?:\/[A-Za-z][a-z]+)+(?![A-Za-z0-9+/=]))(?=[A-Za-z0-9+/=]{8,})(?=[A-Za-z0-9+/=]*(?:[0-9+/=]|[a-z][A-Z]|[A-Z]{2,}[a-z]))[A-Za-z0-9+/=]+)/g;
const OUTBOUND_FORBIDDEN_DASH_RE = /[\u2013\u2014]/;

function isOutboundPrivateIpv4(candidate) {
    const octets = parseCanonicalIpv4(candidate);
    if (!octets) return false;
    const [a, b] = octets;
    return (
        a === 10 ||
        a === 127 ||
        a === 0 ||
        (a === 192 && b === 168) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254)
    );
}

function isOutboundPrivateIpv6(candidate) {
    const zoneIdx = candidate.indexOf('%');
    const addr = zoneIdx >= 0 ? candidate.slice(0, zoneIdx) : candidate;
    if (net.isIP(addr) !== 6) return false;
    const h = parseIpv6Hextets(addr);
    if (!h) return false;
    const zero0To4 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (zero0To4 && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) {
        return true;
    }
    if ((h[0] & 0xffc0) === 0xfe80) return true;
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    // RFC 8215 local-use NAT64 64:ff9b:1::/48
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
    const isEmbeddedV4Prefix =
        // IPv4-mapped ::ffff:0:0/96
        (zero0To4 && h[5] === 0xffff) ||
        // IPv4-compatible ::/96
        (zero0To4 && h[5] === 0) ||
        // SIIT IPv4-translated ::ffff:0:0:0/96
        (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) ||
        // NAT64 well-known 64:ff9b::/96
        (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0);
    if (isEmbeddedV4Prefix) {
        const mappedV4 = `${h[6] >> 8}.${h[6] & 0xff}.${h[7] >> 8}.${h[7] & 0xff}`;
        return isOutboundPrivateIpv4(mappedV4);
    }
    return false;
}

function isValidOutboundIpv6Token(candidate) {
    const zoneIdx = candidate.indexOf('%');
    const addr = zoneIdx >= 0 ? candidate.slice(0, zoneIdx) : candidate;
    return net.isIP(addr) === 6;
}

function resolveOutboundIpv6Match(rawToken) {
    if (isValidOutboundIpv6Token(rawToken)) {
        return { ipv6: rawToken, trailingPort: '' };
    }
    const portMatch = /^(.+)(:(\d{1,5}))$/.exec(rawToken);
    if (portMatch && Number(portMatch[3]) <= 65535 && isValidOutboundIpv6Token(portMatch[1])) {
        return { ipv6: portMatch[1], trailingPort: portMatch[2] };
    }
    return null;
}

function containsOutboundPrivateIp(text) {
    const v6Re = new RegExp(OUTBOUND_IPV6_CANDIDATE_RE.source, 'gi');
    const validV6Spans = [];
    let m = v6Re.exec(text);
    while (m !== null) {
        const resolved = resolveOutboundIpv6Match(m[0]);
        if (resolved) {
            if (isOutboundPrivateIpv6(resolved.ipv6)) return true;
            validV6Spans.push({
                start: m.index,
                end: m.index + resolved.ipv6.length,
            });
        }
        m = v6Re.exec(text);
    }

    let v4ScanText = text;
    if (validV6Spans.length > 0) {
        const chars = text.split('');
        for (const span of validV6Spans) {
            for (let idx = span.start; idx < span.end && idx < chars.length; idx += 1) {
                chars[idx] = ' ';
            }
        }
        v4ScanText = chars.join('');
    }

    const v4Re = new RegExp(OUTBOUND_IPV4_CANDIDATE_RE.source, 'g');
    m = v4Re.exec(v4ScanText);
    while (m !== null) {
        if (isOutboundPrivateIpv4(m[0])) return true;
        m = v4Re.exec(v4ScanText);
    }
    return false;
}

function findPublicUrlSpans(text) {
    const spans = [];
    const startRe = new RegExp(OUTBOUND_PUBLIC_URL_START_RE.source, 'gi');
    const len = text.length;
    let m = startRe.exec(text);
    while (m !== null) {
        const start = m.index;
        let i = start + m[0].length;
        // Validate URL authority (userinfo@host[:port]) strictly via WHATWG URL + RFC 6761 localhost/internal/private checks.
        // Stop authority scan on closing delimiters () , ; so `(https://docs.example.org)/home/...` cannot absorb `)/home/...`.
        let authEnd = i;
        while (authEnd < len && !/[\s"'`<>/?#(),;]/.test(text[authEnd])) {
            authEnd += 1;
        }
        const rawAuthority = text.slice(i, authEnd);
        const atCount = (rawAuthority.match(/@/g) || []).length;
        const atIdx = rawAuthority.lastIndexOf('@');
        const hostPort = atIdx >= 0 ? rawAuthority.slice(atIdx + 1) : rawAuthority;
        let validPublicAuthority = false;
        if (rawAuthority && atCount <= 1 && hostPort) {
            const bracketV6Match = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i.exec(hostPort);
            if (bracketV6Match) {
                const portStr = bracketV6Match[2];
                const portValid = portStr === undefined || Number(portStr) <= 65535;
                if (portValid) {
                    try {
                        const parsedOrigin = new URL(`${m[0]}${rawAuthority}`);
                        const rawHost = parsedOrigin.hostname.toLowerCase();
                        if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
                            const innerV6 = rawHost.slice(1, -1);
                            if (
                                isValidOutboundIpv6Token(innerV6) &&
                                !isOutboundPrivateIpv6(innerV6)
                            ) {
                                validPublicAuthority = true;
                            }
                        }
                    } catch {
                        validPublicAuthority = false;
                    }
                }
            } else {
                const hostPortMatch = /^([^:[\]]+)(?::(\d{1,5}))?$/.exec(hostPort);
                if (hostPortMatch) {
                    const hostOnly = hostPortMatch[1];
                    const portStr = hostPortMatch[2];
                    const portValid = portStr === undefined || Number(portStr) <= 65535;
                    if (portValid && hostOnly) {
                        try {
                            // Validate full authority syntax first, then canonicalize host through http://
                            // so UTS-46 IDN punycode (e.g. bücher.de -> xn--bcher-kva.de) and shorthand/hex/octal
                            // IPv4 (127.1, 0x7f000001) normalize consistently across both special and ssh:// schemes.
                            new URL(`${m[0]}${rawAuthority}`);
                            const canonHost = new URL(`http://${hostOnly}`).hostname
                                .toLowerCase()
                                .replace(/\.$/, '');
                            if (
                                canonHost &&
                                /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
                                    canonHost
                                ) &&
                                canonHost !== 'localhost' &&
                                !canonHost.endsWith('.localhost') &&
                                !isOutboundPrivateIpv4(canonHost) &&
                                !OUTBOUND_INTERNAL_HOST_RE.test(canonHost)
                            ) {
                                validPublicAuthority = true;
                            }
                        } catch {
                            validPublicAuthority = false;
                        }
                    }
                }
            }
        }
        if (!validPublicAuthority) {
            startRe.lastIndex = Math.max(authEnd, start + 1);
            m = startRe.exec(text);
            continue;
        }
        i = authEnd;
        let parenDepth = 0;
        let bracketDepth = 0;
        if (i < len && (text[i] === '/' || text[i] === '?' || text[i] === '#')) {
            while (i < len) {
                const ch = text[i];
                if (/[\s"'`<>]/.test(ch)) break;
                if (ch === '[') {
                    bracketDepth += 1;
                    i += 1;
                    continue;
                }
                if (ch === ']') {
                    if (bracketDepth === 0) break;
                    bracketDepth -= 1;
                    i += 1;
                    continue;
                }
                if (ch === '(') {
                    parenDepth += 1;
                    i += 1;
                    continue;
                }
                if (ch === ')') {
                    if (parenDepth === 0) break;
                    parenDepth -= 1;
                    i += 1;
                    continue;
                }
                i += 1;
            }
        }
        spans.push({ start, end: i });
        startRe.lastIndex = Math.max(i, start + 1);
        m = startRe.exec(text);
    }
    return spans;
}

function isInsideSpan(index, spans) {
    for (const span of spans) {
        if (index >= span.start && index < span.end) return true;
        if (span.start > index) break;
    }
    return false;
}

function containsOutboundLocalPath(text) {
    const urlSpans = findPublicUrlSpans(text);
    const re = new RegExp(OUTBOUND_LOCAL_PATH_ONLY_RE.source, 'gi');
    let m = re.exec(text);
    while (m !== null) {
        if (!isInsideSpan(m.index, urlSpans)) return true;
        m = re.exec(text);
    }
    return false;
}

function scrubOutboundLocalPaths(text) {
    const urlSpans = findPublicUrlSpans(text);
    const re = new RegExp(OUTBOUND_LOCAL_PATH_ONLY_RE.source, 'gi');
    return text.replace(re, (match, offset) =>
        isInsideSpan(offset, urlSpans) ? match : '[redacted-path]'
    );
}

function normalizeForbiddenPatterns(patterns) {
    if (!Array.isArray(patterns)) return [];
    const out = [];
    for (const entry of patterns) {
        if (entry instanceof RegExp) {
            out.push(new RegExp(entry.source, entry.flags.replace(/[gy]/g, '')));
        } else if (typeof entry === 'string' && entry.trim().length > 0) {
            const escaped = entry.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            out.push(new RegExp(escaped, 'i'));
        }
    }
    return out;
}

/**
 * Validate outbound text before publishing externally (PR comments, social posts, webhooks).
 * Fail-closed guard blocking private/Tailscale/loopback IPs, `.local`/`.internal` hostnames,
 * local filesystem paths, secret token patterns, caller-supplied forbidden terms, echoed bearer
 * tokens, and optional en/em-dashes.
 *
 * @param {string} text
 * @param {string[] | { knownTokens?: string[], forbiddenPatterns?: Array<RegExp | string>, forbidEmDash?: boolean, tool?: string }} [options={}]
 */
export function assertSafeOutboundText(text, options = {}) {
    const opts = Array.isArray(options)
        ? { knownTokens: options }
        : options && typeof options === 'object'
          ? options
          : {};
    const tool =
        typeof opts.tool === 'string' && opts.tool.trim()
            ? opts.tool.trim()
            : 'security.outbound_guard';
    const raw = String(text ?? '');
    const forbiddenPatterns = normalizeForbiddenPatterns(opts.forbiddenPatterns);
    for (const pattern of forbiddenPatterns) {
        if (pattern.test(raw)) {
            return errorEnvelope(
                'OUTBOUND_FORBIDDEN_TERM',
                'Blocked forbidden or confidential term in outbound text',
                null,
                tool
            );
        }
    }
    if (containsOutboundPrivateIp(raw)) {
        return errorEnvelope(
            'OUTBOUND_PRIVATE_IP',
            'Blocked private/loopback IPv4 or IPv6 address in outbound text',
            null,
            tool
        );
    }
    if (OUTBOUND_INTERNAL_HOST_RE.test(raw)) {
        return errorEnvelope(
            'OUTBOUND_INTERNAL_HOST',
            'Blocked internal hostname in outbound text',
            null,
            tool
        );
    }
    if (containsOutboundLocalPath(raw)) {
        return errorEnvelope(
            'OUTBOUND_LOCAL_PATH',
            'Blocked local host filesystem path in outbound text',
            null,
            tool
        );
    }
    if (OUTBOUND_SECRET_TOKEN_RE.test(raw)) {
        return errorEnvelope(
            'OUTBOUND_SECRET_PATTERN',
            'Blocked credential/API key pattern in outbound text',
            null,
            tool
        );
    }
    if (opts.forbidEmDash !== false && OUTBOUND_FORBIDDEN_DASH_RE.test(raw)) {
        return errorEnvelope(
            'OUTBOUND_EM_DASH',
            'Blocked en-dash or em-dash character in outbound text',
            null,
            tool
        );
    }
    const knownTokens = Array.isArray(opts.knownTokens) ? opts.knownTokens : [];
    for (const bearerToken of knownTokens) {
        if (typeof bearerToken === 'string' && bearerToken.length >= 8 && raw.includes(bearerToken)) {
            return errorEnvelope(
                'OUTBOUND_TOKEN_ECHO',
                'Blocked known secret token echo in outbound text',
                null,
                tool
            );
        }
    }
    return okEnvelope(tool, 'Outbound text passed leak and style checks', { length: raw.length });
}

function scrubOutboundIps(text) {
    const combinedRe = new RegExp(
        `(${OUTBOUND_IPV6_CANDIDATE_RE.source})|(${OUTBOUND_IPV4_CANDIDATE_RE.source})`,
        'gi'
    );
    const v4Re = new RegExp(OUTBOUND_IPV4_CANDIDATE_RE.source, 'g');
    return text.replace(combinedRe, (match, v6Match) => {
        if (v6Match) {
            const resolved = resolveOutboundIpv6Match(v6Match);
            if (resolved) {
                return `${isOutboundPrivateIpv6(resolved.ipv6) ? '[redacted-ipv6]' : resolved.ipv6}${resolved.trailingPort}`;
            }
            return v6Match.replace(v4Re, (v4) =>
                isOutboundPrivateIpv4(v4) ? '[redacted-ip]' : v4
            );
        }
        return isOutboundPrivateIpv4(match) ? '[redacted-ip]' : match;
    });
}

function applyOutboundScrubPass(text, forbiddenPatterns, replaceEmDash) {
    let out = text
        .replace(OUTBOUND_PEM_PRIVATE_KEY_SCRUB_RE, '[redacted-secret]')
        .replace(new RegExp(OUTBOUND_SECRET_TOKEN_RE.source, 'g'), '[redacted-secret]')
        .replace(SCRUB_PREFIXED_SECRET_RE, '[redacted-secret]')
        .replace(SCRUB_URL_CREDENTIALS_RE, '$1[redacted-credentials]@')
        .replace(OUTBOUND_AUTH_CREDENTIAL_RE, '[redacted-secret]');
    out = scrubOutboundIps(out).replace(
        new RegExp(OUTBOUND_INTERNAL_HOST_RE.source, 'gi'),
        '[redacted-host]'
    );
    out = scrubOutboundLocalPaths(out);
    if (replaceEmDash) {
        out = out.replace(/[\u2013\u2014]/g, '-');
    }
    for (const pattern of forbiddenPatterns) {
        const globalFlags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
        out = out.replace(new RegExp(pattern.source, globalFlags), '[redacted]');
    }
    return out.trim();
}

function clampUtf16Safe(text, maxChars) {
    if (text.length <= maxChars) return text;
    let end = maxChars;
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
    }
    return text.slice(0, end);
}

/**
 * Scrub secrets, private IPs, internal hostnames, local paths, caller-supplied forbidden terms,
 * and optional en/em-dashes from model-generated outbound prose and clamp its length.
 *
 * @param {string} rawProse
 * @param {number | { maxChars?: number, forbiddenPatterns?: Array<RegExp | string>, replaceEmDash?: boolean }} [options={}]
 * @returns {string}
 */
export function sanitizeOutboundProse(rawProse, options = {}) {
    const opts =
        typeof options === 'number'
            ? { maxChars: options }
            : options && typeof options === 'object'
              ? options
              : {};
    const maxChars =
        Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : 320;
    const replaceEmDash = opts.replaceEmDash !== false;
    const forbiddenPatterns = normalizeForbiddenPatterns(opts.forbiddenPatterns);

    let cleaned = applyOutboundScrubPass(String(rawProse ?? ''), forbiddenPatterns, replaceEmDash);
    cleaned = clampUtf16Safe(cleaned, maxChars).trim();

    // Always re-validate after scrubbing and truncation so newly-exposed patterns
    // (from dash replacement, custom term redaction, or truncation) converge safely.
    for (let pass = 0; pass < 3; pass += 1) {
        const check = assertSafeOutboundText(cleaned, {
            forbiddenPatterns,
            forbidEmDash: replaceEmDash,
        });
        if (check.ok) return cleaned;
        cleaned = applyOutboundScrubPass(cleaned, forbiddenPatterns, replaceEmDash);
        cleaned = clampUtf16Safe(cleaned, maxChars).trim();
    }
    const finalCheck = assertSafeOutboundText(cleaned, {
        forbiddenPatterns,
        forbidEmDash: replaceEmDash,
    });
    return finalCheck.ok ? cleaned : '';
}
