/**
 * Telegram notification linking, email-verified.
 *
 * A participant who wants win notifications in Telegram asks for a link. The
 * link (a t.me deep link carrying a one-time PIN) is sent ONLY to the email
 * address it is meant for, so whoever opens it has proved they control that
 * inbox. The PIN is never returned to the browser that asked for it.
 */

const crypto = require('crypto');

const PIN_TTL_MS = 30 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const SETTING_KEY = 'telegram_link_pins';

function readPending(db) {
    let pending = {};
    try { pending = JSON.parse(db.getSetting(SETTING_KEY) || '{}'); } catch (e) { pending = {}; }
    const now = Date.now();
    for (const [k, v] of Object.entries(pending)) {
        if (!v || v.expires < now) delete pending[k];
    }
    return pending;
}

/** Cryptographically random, URL-safe, fits Telegram's /start payload (A-Za-z0-9_-). */
function newPin() {
    return crypto.randomBytes(12).toString('base64url');
}

/**
 * Create a one-time PIN for an email. Returns null when the same email asked
 * less than a minute ago (rate limit), so the endpoint cannot be used to
 * flood someone's inbox.
 */
function createPin(db, email) {
    const pending = readPending(db);
    const now = Date.now();
    for (const v of Object.values(pending)) {
        if (v.email === email && now - (v.createdAt || 0) < RESEND_COOLDOWN_MS) return null;
    }
    const pin = newPin();
    pending[pin] = { email, expires: now + PIN_TTL_MS, createdAt: now };
    db.setSetting(SETTING_KEY, JSON.stringify(pending));
    return pin;
}

function deepLinkFor(pin) {
    const botUsername = process.env.TELEGRAM_BOT_USERNAME || 'CoraTelegramBot';
    return `https://t.me/${botUsername}?start=notify_${pin}`;
}

/** Constant-time check of Telegram's X-Telegram-Bot-Api-Secret-Token header. */
function verifyWebhookSecret(headerValue, secret) {
    if (!secret) return true; // not configured: nothing to verify
    const a = Buffer.from(String(headerValue || ''));
    const b = Buffer.from(String(secret));
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

/** Minimal HTML escape for text sent to Telegram with parse_mode=HTML. */
function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

module.exports = { PIN_TTL_MS, createPin, deepLinkFor, verifyWebhookSecret, escapeHtml, readPending };
