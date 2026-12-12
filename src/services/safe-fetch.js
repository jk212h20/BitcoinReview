/**
 * Outbound JSON fetch for addresses that other people control.
 *
 * A Lightning address and the callback it returns are chosen by whoever
 * submitted the address. Fetching them with plain fetch() lets that person
 * point the server at internal services (cloud metadata, the LND REST port,
 * localhost) or at a redirect that ends there. This module:
 *
 *  - allows https only, default port only, no credentials in the URL
 *  - refuses IP literals and single-label names in blocked ranges
 *  - checks every address the name resolves to AT CONNECT TIME (the check is
 *    the socket's own lookup, so the address that was checked is the address
 *    that is used; there is no check-then-fetch gap)
 *  - follows at most 3 redirects and checks each hop the same way
 *  - caps the response size and the total time
 */

const dns = require('dns');
const https = require('https');
const net = require('net');

const MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10000;

function unsafe(message) {
    const error = new Error(message);
    error.code = 'UNSAFE_URL';
    return error;
}

/** Dotted IPv4 string -> 32-bit unsigned number, or null. */
function ipv4ToInt(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const n = Number(part);
        if (n > 255) return null;
        value = value * 256 + n;
    }
    return value;
}

// [network, prefix length] pairs that must never be reached from here.
const BLOCKED_V4 = [
    ['0.0.0.0', 8],        // "this" network
    ['10.0.0.0', 8],       // private
    ['100.64.0.0', 10],    // carrier-grade NAT
    ['127.0.0.0', 8],      // loopback
    ['169.254.0.0', 16],   // link-local, cloud metadata
    ['172.16.0.0', 12],    // private
    ['192.0.0.0', 24],     // IETF protocol assignments
    ['192.0.2.0', 24],     // documentation
    ['192.88.99.0', 24],   // 6to4 relay
    ['192.168.0.0', 16],   // private
    ['198.18.0.0', 15],    // benchmarking
    ['198.51.100.0', 24],  // documentation
    ['203.0.113.0', 24],   // documentation
    ['224.0.0.0', 4],      // multicast
    ['240.0.0.0', 4]       // reserved, broadcast
].map(([net_, bits]) => [ipv4ToInt(net_), bits]);

function isBlockedV4(ip) {
    const value = ipv4ToInt(ip);
    if (value === null) return true; // unparseable: refuse
    return BLOCKED_V4.some(([network, bits]) => {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        return ((value & mask) >>> 0) === ((network & mask) >>> 0);
    });
}

/** IPv6 string -> array of eight 16-bit groups, or null. */
function parseV6(input) {
    let ip = input.split('%')[0];
    const lastColon = ip.lastIndexOf(':');
    if (ip.includes('.')) {
        const v4 = ipv4ToInt(ip.slice(lastColon + 1));
        if (v4 === null) return null;
        ip = ip.slice(0, lastColon + 1) + ((v4 >>> 16) & 0xffff).toString(16) + ':' + (v4 & 0xffff).toString(16);
    }
    const halves = ip.split('::');
    if (halves.length > 2) return null;
    const toGroups = text => (text === '' ? [] : text.split(':'));
    const head = toGroups(halves[0]);
    const tail = halves.length === 2 ? toGroups(halves[1]) : [];
    if (halves.length === 1 && head.length !== 8) return null;
    const missing = 8 - head.length - tail.length;
    if (halves.length === 2 && missing < 1) return null;
    const groups = [...head, ...new Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
    if (groups.length !== 8) return null;
    const result = groups.map(g => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
    return result.some(Number.isNaN) ? null : result;
}

function isBlockedV6(ip) {
    const g = parseV6(ip);
    if (!g) return true;
    const embeddedV4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    // ::, ::1
    if (g.slice(0, 7).every(x => x === 0) && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d): judge the IPv4 part
    if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isBlockedV4(embeddedV4());
    // NAT64 well-known prefix 64:ff9b::/96: judge the IPv4 part
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return isBlockedV4(embeddedV4());
    if ((g[0] & 0xfe00) === 0xfc00) return true;   // unique local fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true;   // link-local fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return true;   // multicast
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
    if (g[0] === 0x2001 && g[1] === 0) return true;      // Teredo
    if (g[0] === 0x2002) return true;                    // 6to4
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard prefix
    return false;
}

/** True when the address must not be contacted. Unparseable input counts as blocked. */
function isBlockedIp(ip) {
    const text = String(ip || '').replace(/^\[|\]$/g, '');
    const family = net.isIP(text);
    if (family === 4) return isBlockedV4(text);
    if (family === 6) return isBlockedV6(text);
    return true;
}

/** Parse and vet a URL before any connection. Returns the URL object. */
function validateUrl(input) {
    let url;
    try {
        url = new URL(String(input));
    } catch {
        throw unsafe('Not a valid URL');
    }
    if (url.protocol !== 'https:') throw unsafe('Only https URLs are allowed');
    if (url.username || url.password) throw unsafe('URLs with credentials are not allowed');
    if (url.port && url.port !== '443') throw unsafe('Only the default https port is allowed');
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) throw unsafe('URL has no host');
    if (net.isIP(host)) {
        if (isBlockedIp(host)) throw unsafe('URL points at a private or reserved address');
    } else {
        if (!host.includes('.')) throw unsafe('Single-label host names are not allowed');
        if (/(^|\.)(localhost|local|internal|localdomain|lan|home|corp)$/.test(host)) {
            throw unsafe('Local host names are not allowed');
        }
    }
    return url;
}

/**
 * A dns.lookup replacement that refuses to hand back a blocked address.
 * `resolver` is injectable for tests; production uses dns.lookup.
 */
function createCheckedLookup(resolver = dns.lookup) {
    return function checkedLookup(hostname, options, callback) {
        const opts = typeof options === 'function' ? {} : (options || {});
        const done = typeof options === 'function' ? options : callback;
        resolver(hostname, { ...opts, all: true }, (err, addresses) => {
            if (err) return done(err);
            const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
            if (list.length === 0) return done(unsafe('Host did not resolve'));
            const bad = list.find(entry => isBlockedIp(entry.address));
            if (bad) return done(unsafe('Host resolves to a private or reserved address'));
            if (opts.all) return done(null, list);
            return done(null, list[0].address, list[0].family);
        });
    };
}

/** One request, no redirect following. Resolves { status, headers, body }. */
function requestOnce(url, { lookup, requestFn, timeoutMs, maxBytes, headers }) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(value);
        };
        const req = requestFn({
            protocol: 'https:',
            hostname: url.hostname.replace(/^\[|\]$/g, ''),
            port: 443,
            path: url.pathname + url.search,
            method: 'GET',
            headers: { Accept: 'application/json', 'User-Agent': 'BitcoinReviewsRaffle/1.0', ...(headers || {}) },
            lookup
        }, res => {
            const chunks = [];
            let size = 0;
            res.on('data', chunk => {
                size += chunk.length;
                if (size > maxBytes) {
                    req.destroy();
                    finish(reject, new Error('Response is too large'));
                    return;
                }
                chunks.push(chunk);
            });
            res.on('end', () => finish(resolve, {
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8')
            }));
            res.on('error', error => finish(reject, error));
        });
        const timer = setTimeout(() => {
            req.destroy();
            finish(reject, new Error('Request timed out'));
        }, timeoutMs);
        req.on('error', error => finish(reject, error));
        req.end();
    });
}

/**
 * GET a URL and parse the body as JSON, with the protections above.
 * Throws an Error with .status for non-2xx answers and .code = 'UNSAFE_URL'
 * for anything the policy refuses.
 */
async function safeGetJson(input, options = {}) {
    const settings = {
        lookup: options.lookup || createCheckedLookup(),
        requestFn: options.requestFn || https.request,
        timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS,
        maxBytes: options.maxBytes || DEFAULT_MAX_BYTES,
        headers: options.headers
    };
    let current = input;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const url = validateUrl(current);
        const response = await requestOnce(url, settings);
        if (response.status >= 300 && response.status < 400 && response.headers.location) {
            current = new URL(response.headers.location, url).href;
            continue;
        }
        if (response.status < 200 || response.status >= 300) {
            const error = new Error(`HTTP ${response.status}`);
            error.status = response.status;
            throw error;
        }
        try {
            return JSON.parse(response.body);
        } catch {
            throw new Error('Response is not valid JSON');
        }
    }
    throw unsafe('Too many redirects');
}

module.exports = { safeGetJson, validateUrl, isBlockedIp, createCheckedLookup };
