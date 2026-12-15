/**
 * Admin email alerts. They replace the retired Telegram bot alerts.
 *
 * Recipients come only from the ADMIN_ALERT_EMAILS environment variable
 * (comma or semicolon separated). Nothing is sent when it is unset.
 *
 * An alert says that something needs attention and links to the login-only
 * admin page (/admin or /admin/review/<id>) on this site's own origin. It never
 * carries participant data, a payout address, a claim token or an approval
 * bearer: the builders below only read numbers (ids, blocks, counts, sats) and
 * one short, escaped merchant name, and ignore every other field they are given.
 *
 * Delivery state lives in the existing settings key/value table (no schema
 * change). A key is recorded in `raffle_alerts_sent` only AFTER the mail
 * transport accepted the message; dev mode (mail service not configured) and
 * failures count as not delivered. An undelivered alert is parked in
 * `admin_alert_queue` and retried by the 5-minute watcher via retryQueued().
 */

const db = require('./database');
const email = require('./email');
const { esc } = require('./html-escape');

const MAX_RECIPIENTS = 5;
const MAX_SENT_KEYS = 200;         // dedup memory (same setting the old Telegram alerts used)
const MAX_QUEUE = 50;              // undelivered alerts kept for retry
const MAX_ATTEMPTS = 2016;         // about a week at one retry per 5 minutes, then dropped
const REVIEW_ALERTS_PER_HOUR = 10; // a review flood must not flood the inbox

const SENT_SETTING = 'raffle_alerts_sent';
const QUEUE_SETTING = 'admin_alert_queue';
const REVIEW_WINDOW_SETTING = 'admin_alert_review_window';

const EMAIL_SHAPE = /^[^\s@,;<>"']+@[^\s@,;<>"']+\.[^\s@,;<>"']+$/;

const inFlight = new Set();
let warnedNotConfigured = false;

// -- configuration ----------------------------------------------------------

function getRecipients(env = process.env) {
    const out = [];
    for (const part of String(env.ADMIN_ALERT_EMAILS || '').split(/[,;]/)) {
        const address = part.trim().toLowerCase();
        if (EMAIL_SHAPE.test(address) && !out.includes(address)) out.push(address);
        if (out.length >= MAX_RECIPIENTS) break;
    }
    return out;
}

/** Origin (scheme + host) of BASE_URL, or '' when it is missing or not http(s). */
function getOrigin(baseUrl = process.env.BASE_URL) {
    try {
        const url = new URL(String(baseUrl || '').trim());
        return (url.protocol === 'https:' || url.protocol === 'http:') ? url.origin : '';
    } catch (e) {
        return '';
    }
}

/** Absolute link on this site, or just the path when no origin is configured. */
function link(pathname) {
    return getOrigin() + pathname;
}

// -- content ----------------------------------------------------------------

function int(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function plain(value, max) {
    return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

const fmt = n => Number(n).toLocaleString('en-US');

/** The few validated fields an alert is built from. null = invalid. */
function normalize(type, data) {
    const d = data || {};
    switch (type) {
        case 'review': {
            const ticketId = int(d.ticketId);
            return ticketId === null ? null : { ticketId, merchant: plain(d.merchant, 80) };
        }
        case 'manual-payout': {
            const raffleId = int(d.raffleId);
            const block = int(d.block);
            return raffleId === null || block === null ? null : { raffleId, block, prizeSats: int(d.prizeSats) || 0 };
        }
        case 'drawn':
        case 'manual-due':
        case 'no-prize':
        case 'missed':
        case 'draw-error':
        case 'warning': {
            const block = int(d.block);
            if (block === null) return null;
            return { block, tickets: int(d.tickets) || 0, prizeSats: int(d.prizeSats) || 0, auto: d.auto === true };
        }
        default:
            return null;
    }
}

function keyFor(type, n) {
    switch (type) {
        case 'review': return `review:${n.ticketId}`;
        case 'manual-payout': return `manual-payout:${n.raffleId}`;
        default: return `${type}:${n.block}`;
    }
}

function describe(type, n, extra) {
    const block = '#' + fmt(n.block || 0);
    switch (type) {
        case 'review': {
            const lines = [`A new review (ticket #${n.ticketId}) was submitted${n.merchant ? ' for ' + n.merchant : ''} and may need your approval.`];
            if (extra && extra.suppressed) {
                lines.push(`${extra.suppressed} earlier new-review alert(s) were not emailed to avoid flooding your inbox. They are waiting in the admin dashboard.`);
            }
            return { subject: `[Reviews Raffle] New review #${n.ticketId}`, lines, path: `/admin/review/${n.ticketId}`, cta: 'Open this review' };
        }
        case 'manual-payout':
            return {
                subject: `[Reviews Raffle] A winner is waiting for payment (block ${block})`,
                lines: [
                    `A winner left a Lightning address for the raffle at block ${block} (prize ${fmt(n.prizeSats)} sats).`,
                    'The address is only shown in the admin dashboard. Pay from your wallet, then press "Mark Paid" there. If the winner corrects the address later you will not get another email, so check the dashboard before paying.'
                ],
                path: '/admin',
                cta: 'Open the admin dashboard'
            };
        case 'drawn':
            return {
                subject: `[Reviews Raffle] Raffle drawn (block ${block})`,
                lines: [
                    `The raffle for block ${block} was drawn: ${fmt(n.tickets)} ticket(s), prize ${fmt(n.prizeSats)} sats.`,
                    'Check the dashboard for the winner email status and the payout.'
                ],
                path: '/admin',
                cta: 'Open the admin dashboard'
            };
        case 'draw-error':
            return {
                subject: `[Reviews Raffle] Raffle draw failed (block ${block})`,
                lines: [
                    `The automatic draw for block ${block} failed. It is retried every 5 minutes.`,
                    'The server logs have the reason. You can also run the draw by hand from the dashboard.'
                ],
                path: '/admin',
                cta: 'Open the admin dashboard'
            };
        case 'manual-due':
            return {
                subject: `[Reviews Raffle] Raffle block ${block} is mined`,
                lines: [`Block ${block} is mined with ${fmt(n.tickets)} approved ticket(s). Draw mode is manual, so nothing was drawn.`],
                path: '/admin',
                cta: 'Run the draw from the dashboard'
            };
        case 'no-prize':
            return {
                subject: `[Reviews Raffle] Raffle block ${block} is mined, prize pool empty`,
                lines: [`Block ${block} is mined with ${fmt(n.tickets)} approved ticket(s), but the prize pool is empty, so no draw ran. Top up the pool and run it from the dashboard.`],
                path: '/admin',
                cta: 'Open the admin dashboard'
            };
        case 'missed':
            return {
                subject: `[Reviews Raffle] Undrawn raffle period (block ${block})`,
                lines: [`Block ${block} was mined with ${fmt(n.tickets)} approved ticket(s) but no raffle ran. Decide whether to run a catch-up draw (it spends half of the pool).`],
                path: '/admin',
                cta: 'Open the admin dashboard'
            };
        case 'warning':
            return {
                subject: `[Reviews Raffle] Raffle in about 24 hours (block ${block})`,
                lines: [
                    `Block ${block} is about 144 blocks away. Approved tickets in the pool: ${fmt(n.tickets)}.`,
                    n.auto ? 'Auto-trigger is on.' : 'Manual trigger is required once the block is mined.'
                ],
                path: '/admin',
                cta: 'Open the admin dashboard'
            };
        default:
            return null;
    }
}

function render(type, n, extra) {
    const d = describe(type, n, extra);
    if (!d) return null;
    const url = link(d.path);
    const text = [...d.lines, '', `${d.cta} (admin login required):`, url, '', '- Reviews Raffle'].join('\n');
    const html = '<div style="font-family:Arial,sans-serif;line-height:1.5;color:#333">'
        + d.lines.map(l => `<p>${esc(l)}</p>`).join('')
        + `<p><a href="${esc(url)}">${esc(d.cta)}</a> (admin login required)</p>`
        + `<p style="color:#888;font-size:12px">${esc(url)}</p></div>`;
    return { subject: d.subject, text, html };
}

// -- state (settings key/value; each read-modify-write below is synchronous) --

function readJson(key, fallback) {
    try {
        const parsed = JSON.parse(db.getSetting(key) || '');
        return parsed && typeof parsed === typeof fallback ? parsed : fallback;
    } catch (e) {
        return fallback;
    }
}

const readSent = () => { const v = readJson(SENT_SETTING, []); return Array.isArray(v) ? v : []; };
const readQueue = () => { const v = readJson(QUEUE_SETTING, []); return Array.isArray(v) ? v : []; };

function markSent(key) {
    const sent = readSent().filter(k => k !== key);
    sent.push(key);
    db.setSetting(SENT_SETTING, JSON.stringify(sent.slice(-MAX_SENT_KEYS)));
}

/** Replace (or, with null, remove) the queue entry for `key`. Keeps the newest MAX_QUEUE. */
function queueUpdate(key, fn) {
    const items = readQueue();
    const index = items.findIndex(i => i && i.key === key);
    const next = fn(index >= 0 ? items[index] : null);
    if (index >= 0) items.splice(index, 1);
    if (next) items.push(next);
    db.setSetting(QUEUE_SETTING, JSON.stringify(items.slice(-MAX_QUEUE)));
}

// -- logging: short, never an address ---------------------------------------

function safeError(value) {
    return String(value == null ? 'unknown error' : value)
        .replace(/[^\s@,;<>"']+@[^\s@,;<>"']+/g, '[address]')
        .replace(/\s+/g, ' ')
        .slice(0, 120);
}

function logFailure(key, attempts, error) {
    if (attempts <= 3 || attempts % 12 === 0) {
        console.warn(`Admin alert ${key} not delivered (attempt ${attempts}): ${safeError(error)}`);
    }
}

// -- delivery ---------------------------------------------------------------

async function deliver(rendered, recipients) {
    try {
        const result = await email.sendEmail(recipients, rendered.subject, rendered.html, rendered.text, { redactRecipient: true });
        if (result && result.success === true && !result.dev) return { ok: true };
        if (result && result.dev) return { ok: false, error: 'email service is not configured' };
        return { ok: false, error: result && result.error };
    } catch (err) {
        return { ok: false, error: err && err.message };
    }
}

/** Hourly window for review alerts. Suppressed counts carry over to the next window. */
function reviewWindow() {
    const now = Date.now();
    const w = readJson(REVIEW_WINDOW_SETTING, {});
    if (typeof w.start === 'number' && now - w.start < 3600 * 1000) {
        return { start: w.start, sent: Number(w.sent) || 0, suppressed: Number(w.suppressed) || 0 };
    }
    return { start: now, sent: 0, suppressed: Number(w.suppressed) || 0 };
}

/**
 * Raise an admin alert. Resolves to { status } and never throws:
 *   sent | queued (delivery failed, retried later) | duplicate | suppressed |
 *   not_configured | invalid | error
 */
async function notify(type, data) {
    try {
        const recipients = getRecipients();
        if (!recipients.length) {
            if (!warnedNotConfigured) {
                warnedNotConfigured = true;
                console.warn('ADMIN_ALERT_EMAILS is not set: admin alerts are not sent');
            }
            return { status: 'not_configured' };
        }
        const n = normalize(type, data);
        if (!n) return { status: 'invalid' };
        const key = keyFor(type, n);

        if (inFlight.has(key) || readSent().includes(key) || readQueue().some(i => i && i.key === key)) {
            return { status: 'duplicate', key };
        }

        let extra = null;
        if (type === 'review') {
            const w = reviewWindow();
            if (w.sent >= REVIEW_ALERTS_PER_HOUR) {
                w.suppressed += 1;
                db.setSetting(REVIEW_WINDOW_SETTING, JSON.stringify(w));
                markSent(key); // skipped on purpose (not a failed delivery): never retried
                return { status: 'suppressed', key };
            }
            extra = { suppressed: w.suppressed };
        }

        inFlight.add(key);
        let outcome;
        try {
            outcome = await deliver(render(type, n, extra), recipients);
        } finally {
            inFlight.delete(key);
        }

        if (outcome.ok) {
            markSent(key);
            if (type === 'review') {
                const w = reviewWindow();
                w.sent += 1;
                w.suppressed = 0;
                db.setSetting(REVIEW_WINDOW_SETTING, JSON.stringify(w));
            }
            console.log(`Admin alert sent: ${key}`);
            return { status: 'sent', key };
        }

        queueUpdate(key, () => ({ key, type, data: n, attempts: 1, firstAt: Date.now() }));
        logFailure(key, 1, outcome.error);
        return { status: 'queued', key };
    } catch (err) {
        console.error('Admin alert error:', safeError(err && err.message));
        return { status: 'error' };
    }
}

/** Retry parked alerts. Called by the 5-minute watcher. */
async function retryQueued() {
    const summary = { sent: 0, failed: 0, dropped: 0 };
    try {
        const recipients = getRecipients();
        if (!recipients.length) return summary;
        for (const item of readQueue()) {
            if (!item || inFlight.has(item.key)) continue;
            const n = normalize(item.type, item.data);
            if (!n) { queueUpdate(item.key, () => null); summary.dropped += 1; continue; }

            inFlight.add(item.key);
            let outcome;
            try {
                outcome = await deliver(render(item.type, n, null), recipients);
            } finally {
                inFlight.delete(item.key);
            }

            if (outcome.ok) {
                markSent(item.key);
                queueUpdate(item.key, () => null);
                summary.sent += 1;
                console.log(`Admin alert sent on retry: ${item.key}`);
                continue;
            }
            const attempts = (Number(item.attempts) || 0) + 1;
            if (attempts > MAX_ATTEMPTS) {
                queueUpdate(item.key, () => null);
                summary.dropped += 1;
                console.warn(`Admin alert ${item.key} dropped after ${MAX_ATTEMPTS} failed attempts`);
            } else {
                queueUpdate(item.key, cur => cur && { ...cur, attempts });
                summary.failed += 1;
                logFailure(item.key, attempts, outcome.error);
            }
        }
    } catch (err) {
        console.error('Admin alert retry error:', safeError(err && err.message));
    }
    return summary;
}

module.exports = {
    notify,
    retryQueued,
    getRecipients,
    getOrigin,
    MAX_ATTEMPTS,
    MAX_QUEUE,
    MAX_SENT_KEYS,
    REVIEW_ALERTS_PER_HOUR
};
