/**
 * Admin authentication service.
 *
 * Responsibilities:
 *   - Password storage: scrypt-hashed in the settings table (`admin_password_hash`),
 *     with fallback to the ADMIN_PASSWORD env var if no hash is stored yet
 *     (so the first deploy still has a usable login).
 *   - Session: a signed HttpOnly cookie (HMAC-SHA256) containing a 7-day
 *     sliding expiry and a session epoch. No server-side session store: changing
 *     the password bumps the epoch, which ends every existing session.
 *   - Programmatic access: a raw password in the X-Admin-Password header or the
 *     request body still works. A password in the URL does not (it ends up in
 *     logs, history and Referer headers).
 *   - Cookie-authenticated requests that change state must come from this site
 *     (Sec-Fetch-Site / Origin / Referer), see requestIsSameOrigin.
 *
 * Why scrypt over bcrypt: it's in Node's stdlib, so no new dependency is needed,
 * and it's memory-hard → resists GPU cracking similarly to argon2/bcrypt.
 */

const crypto = require('crypto');

const COOKIE_NAME = 'admin_session';
const COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days, sliding
const EPOCH_SETTING = 'admin_session_epoch';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SCRYPT_N = 16384;   // CPU/memory cost
const SCRYPT_KEYLEN = 64; // output bytes
const SCRYPT_SALT_BYTES = 16;

/**
 * Derive a 32-byte key from ADMIN_PASSWORD (or a dedicated SESSION_SECRET)
 * to sign session cookies. Rotating ADMIN_PASSWORD automatically invalidates
 * all existing sessions, which is what we want.
 */
let ephemeralSecret = null;
function getCookieSigningKey() {
    let secret = process.env.SESSION_SECRET || process.env.ADMIN_PASSWORD;
    if (!secret) {
        // No configured secret: use a random per-process one instead of a
        // value anyone can read in the source. Sessions then end on restart.
        if (!ephemeralSecret) {
            ephemeralSecret = crypto.randomBytes(32).toString('hex');
            console.warn('⚠️  SESSION_SECRET and ADMIN_PASSWORD are not set: admin sessions use a temporary key and end on restart. Set SESSION_SECRET.');
        }
        secret = ephemeralSecret;
    }
    return crypto.createHash('sha256').update('admin-session:' + secret).digest();
}

/**
 * Hash a plaintext password with scrypt + random salt.
 * Output format: `scrypt$N$saltHex$hashHex`
 */
function hashPassword(plain) {
    if (!plain || typeof plain !== 'string') {
        throw new Error('Password must be a non-empty string');
    }
    const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
    const hash = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN, { N: SCRYPT_N });
    return `scrypt$${SCRYPT_N}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/**
 * Verify a plaintext password against a stored hash (constant-time).
 * Returns boolean.
 */
function verifyHash(plain, stored) {
    if (!plain || !stored) return false;
    const parts = stored.split('$');
    if (parts.length !== 4 || parts[0] !== 'scrypt') return false;
    const N = parseInt(parts[1], 10);
    const salt = Buffer.from(parts[2], 'hex');
    const expected = Buffer.from(parts[3], 'hex');
    try {
        const actual = crypto.scryptSync(plain, salt, expected.length, { N });
        return crypto.timingSafeEqual(actual, expected);
    } catch (e) {
        return false;
    }
}

/**
 * Verify a plaintext password against the currently-active admin password.
 * Priority: stored hash in DB → ADMIN_PASSWORD env var.
 * @param {string} plain - password candidate
 * @param {object} db - database service (must expose getSetting)
 */
function verifyPassword(plain, db) {
    if (!plain) return false;
    try {
        const stored = db && db.getSetting && db.getSetting('admin_password_hash');
        if (stored) {
            return verifyHash(plain, stored);
        }
    } catch (e) { /* fall through to env */ }
    const env = process.env.ADMIN_PASSWORD;
    if (!env) return false;
    // Constant-time env comparison
    const a = Buffer.from(plain);
    const b = Buffer.from(env);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

/**
 * Set a new admin password (hashed, stored in settings table).
 */
function setPassword(plain, db) {
    const hash = hashPassword(plain);
    db.setSetting('admin_password_hash', hash);
}

/**
 * One-time recovery switch for a lost admin password.
 * With ADMIN_PASSWORD_RESET=1 and a strong ADMIN_PASSWORD (12+ characters), the
 * stored hash is deleted at startup so the ADMIN_PASSWORD env var is the login
 * again, and every existing session ends. Remove ADMIN_PASSWORD_RESET afterwards:
 * while it is set, each restart discards a password changed in the admin panel.
 * Returns true when the reset ran.
 */
function applyPasswordReset(db, env = process.env) {
    if (env.ADMIN_PASSWORD_RESET !== '1') return false;
    if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 12) {
        console.warn('⚠️  ADMIN_PASSWORD_RESET ignored: ADMIN_PASSWORD must be at least 12 characters.');
        return false;
    }
    db.deleteSetting('admin_password_hash');
    revokeAllSessions(db);
    console.warn('🔑 ADMIN_PASSWORD_RESET: stored admin password cleared, ADMIN_PASSWORD env is active. Remove ADMIN_PASSWORD_RESET now.');
    return true;
}

// ── Signed cookie session ────────────────────────────────────────────────

/** Sign a payload string → `payload.hmacHex` */
function signToken(payload) {
    const key = getCookieSigningKey();
    const mac = crypto.createHmac('sha256', key).update(payload).digest('hex');
    return payload + '.' + mac;
}

/** Verify a signed token; returns decoded payload object or null */
function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const idx = token.lastIndexOf('.');
    if (idx < 0) return null;
    const payload = token.slice(0, idx);
    const mac = token.slice(idx + 1);
    const key = getCookieSigningKey();
    const expected = crypto.createHmac('sha256', key).update(payload).digest('hex');
    try {
        const a = Buffer.from(mac, 'hex');
        const b = Buffer.from(expected, 'hex');
        if (a.length !== b.length) return null;
        if (!crypto.timingSafeEqual(a, b)) return null;
    } catch (e) { return null; }
    // Payload: base64(JSON)
    try {
        const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof decoded.exp === 'number' && decoded.exp > Date.now() && (decoded.ep || '') === currentEpoch()) {
            return decoded;
        }
        return null;
    } catch (e) { return null; }
}

/**
 * Session epoch: a random value stored in settings. Every token carries the
 * epoch it was issued under; changing it (revokeAllSessions) ends all sessions.
 * Tokens issued before epochs existed carry none and match an unset epoch.
 */
function currentEpoch() {
    try {
        const database = require('./database');
        return (database.getSetting && database.getSetting(EPOCH_SETTING)) || '';
    } catch (e) {
        return '';
    }
}

/** End every admin session, including the caller's (re-issue their cookie after). */
function revokeAllSessions(db) {
    db.setSetting(EPOCH_SETTING, crypto.randomBytes(16).toString('hex'));
}

/** Build a fresh signed session token with a 7-day exp */
function createSessionToken() {
    const payload = { sub: 'admin', exp: Date.now() + COOKIE_MAX_AGE_MS, ep: currentEpoch() };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return signToken(encoded);
}

/** Parse cookies from a request (no cookie-parser dependency) */
function parseCookies(req) {
    const out = {};
    const header = req.headers && req.headers.cookie;
    if (!header) return out;
    header.split(';').forEach(pair => {
        const eq = pair.indexOf('=');
        if (eq < 0) return;
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
    });
    return out;
}

/**
 * Write the session cookie on the response.
 * Uses Secure when BASE_URL is https (production); otherwise omits so localhost works.
 */
function setSessionCookie(res, req) {
    const token = createSessionToken();
    const isHttps = (req && ((req.protocol === 'https') || (req.headers && req.headers['x-forwarded-proto'] === 'https')))
        || /^https:/i.test(process.env.BASE_URL || '');
    const parts = [
        `${COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        `Max-Age=${Math.floor(COOKIE_MAX_AGE_MS / 1000)}`,
        'HttpOnly',
        'SameSite=Lax'
    ];
    if (isHttps) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
}

/** Clear the session cookie (logout) */
function clearSessionCookie(res) {
    res.setHeader('Set-Cookie',
        `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`
    );
}

/** Does the request carry a valid admin session cookie? */
function hasValidSession(req) {
    const cookies = parseCookies(req);
    const token = cookies[COOKIE_NAME];
    return !!verifyToken(token);
}

/**
 * Is a state-changing request coming from this site? Browsers attach
 * Sec-Fetch-Site (which page script cannot forge) to every request; Origin or
 * Referer is the fallback for older ones. A request with none of them is
 * refused: every browser form or fetch sends at least one.
 */
function requestIsSameOrigin(req) {
    const headers = req.headers || {};
    const site = headers['sec-fetch-site'];
    if (site) return site === 'same-origin' || site === 'none';
    const source = headers.origin || headers.referer;
    if (!source) return false;
    const allowed = new Set();
    for (const value of [headers.host, headers['x-forwarded-host']]) {
        if (value) allowed.add(String(value).split(',')[0].trim().toLowerCase());
    }
    try { allowed.add(new URL(process.env.BASE_URL).host.toLowerCase()); } catch (e) { /* BASE_URL unset */ }
    try {
        return allowed.has(new URL(source).host.toLowerCase());
    } catch (e) {
        return false;
    }
}

/**
 * Unified check used by admin routes:
 *   1. Valid signed session cookie → 'session'. For a request that changes
 *      state (not GET/HEAD/OPTIONS) it must also come from this site; otherwise
 *      the check fails and req.csrfRejected is set.
 *   2. Valid password in the X-Admin-Password header or the request body →
 *      'password'. A custom header or a secret in the body cannot be sent by a
 *      cross-site form, so no origin check is needed.
 *
 * Returns 'session', 'password' or false. The session cookie is refreshed
 * (sliding window) when authenticated.
 */
function isAuthenticated(req, res, db) {
    if (hasValidSession(req)) {
        if (!SAFE_METHODS.has(String(req.method || 'GET').toUpperCase()) && !requestIsSameOrigin(req)) {
            req.csrfRejected = true;
            return false;
        }
        // Sliding refresh: re-issue cookie so the window extends on activity
        if (res && !res.headersSent) {
            try { setSessionCookie(res, req); } catch (e) {}
        }
        return 'session';
    }
    const pw = (req.headers && req.headers['x-admin-password'])
        || (req.body && req.body.password);
    if (pw && verifyPassword(pw, db)) {
        if (res && !res.headersSent) {
            try { setSessionCookie(res, req); } catch (e) {}
        }
        return 'password';
    }
    return false;
}

module.exports = {
    COOKIE_NAME,
    hashPassword,
    verifyHash,
    verifyPassword,
    setPassword,
    applyPasswordReset,
    createSessionToken,
    parseCookies,
    setSessionCookie,
    clearSessionCookie,
    hasValidSession,
    isAuthenticated,
    requestIsSameOrigin,
    revokeAllSessions
};
