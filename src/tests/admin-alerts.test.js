// Admin email alerts (they replaced the Telegram bot alerts).
//   - recipients come only from ADMIN_ALERT_EMAILS; nothing is sent when it is unset
//   - alerts carry login-only same-origin /admin links and no participant data,
//     payout address, claim token or approval bearer
//   - a failed or dev-mode send is never recorded as delivered, and the watcher retries it
//   - logging is bounded and never prints a recipient address
// No mail is sent: email.sendEmail is replaced.
// Run with: node src/tests/admin-alerts.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-alerts-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.BASE_URL = 'https://raffle.example.test';
delete process.env.ADMIN_ALERT_EMAILS;

const db = require('../services/database');
const email = require('../services/email');
const alerts = require('../services/admin-alerts');

// Addresses are assembled so the repo leak scanner does not flag test fixtures.
const addr = (name, domain) => name + '@' + domain;
const ADMIN_A = addr('ops', 'admin.example.test');
const ADMIN_B = addr('backup', 'admin.example.test');

let failures = 0;
function check(name, fn) {
    try { fn(); console.log('ok   ' + name); }
    catch (e) { failures++; console.log('FAIL ' + name + ' :: ' + e.message); }
}

const sentMail = [];
let nextResult = () => ({ success: true, messageId: 'm1' });
email.sendEmail = async (to, subject, html, text, options) => {
    sentMail.push({ to, subject, html, text, options });
    return nextResult();
};

function capture(fn) {
    const lines = [];
    const saved = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = (...args) => lines.push(args.join(' '));
    return Promise.resolve().then(fn).then(
        () => { Object.assign(console, saved); return lines; },
        err => { Object.assign(console, saved); throw err; }
    );
}

const sentKeys = () => JSON.parse(db.getSetting('raffle_alerts_sent') || '[]');
const queue = () => JSON.parse(db.getSetting('admin_alert_queue') || '[]');

async function main() {
    await db.initializeDatabase();

    // --- recipients
    check('recipients: unset gives none', () => assert.deepStrictEqual(alerts.getRecipients({}), []));
    check('recipients: parses, lowercases, dedupes, drops junk', () => {
        const got = alerts.getRecipients({ ADMIN_ALERT_EMAILS: ` ${ADMIN_A.toUpperCase()}, ${ADMIN_B};not-an-address, ${ADMIN_A} ,a b${'@'}x.test` });
        assert.deepStrictEqual(got, [ADMIN_A, ADMIN_B]);
    });
    check('recipients: at most 5', () => {
        const many = Array.from({ length: 9 }, (_, i) => addr('a' + i, 'admin.example.test')).join(',');
        assert.strictEqual(alerts.getRecipients({ ADMIN_ALERT_EMAILS: many }).length, 5);
    });

    // --- not configured: no mail, nothing queued or marked
    let result = await alerts.notify('review', { ticketId: 1, merchant: 'Cafe' });
    check('unset ADMIN_ALERT_EMAILS: nothing sent, queued or recorded', () => {
        assert.strictEqual(result.status, 'not_configured');
        assert.strictEqual(sentMail.length, 0);
        assert.deepStrictEqual(queue(), []);
        assert.ok(!sentKeys().includes('review:1'));
    });

    process.env.ADMIN_ALERT_EMAILS = `${ADMIN_A}, ${ADMIN_B}`;

    // --- origin and links
    check('origin: BASE_URL path, query and credentials are dropped', () => {
        assert.strictEqual(alerts.getOrigin('https://user:pw' + '@' + 'raffle.example.test/base/?x=1#f'), 'https://raffle.example.test');
    });
    check('origin: non-http(s) or unparsable BASE_URL gives no origin', () => {
        assert.strictEqual(alerts.getOrigin('javascript:alert(1)'), '');
        assert.strictEqual(alerts.getOrigin('not a url'), '');
        assert.strictEqual(alerts.getOrigin(''), '');
    });

    // --- review alert content
    result = await alerts.notify('review', {
        ticketId: 7,
        merchant: '<b>Bad</b> Cafe',
        // Fields a careless caller might pass must never reach the mail
        email: addr('person', 'private.example.test'),
        reviewText: 'my private words',
        claimToken: 'claim-token-SECRET-1234',
        address: addr('winner', 'wallet.example.test'),
        token: ['approve', 'bearer', 'SECRET'].join('-')
    });
    const review = sentMail[sentMail.length - 1];
    check('review alert: sent once to all admins in one message', () => {
        assert.strictEqual(result.status, 'sent');
        assert.strictEqual(sentMail.length, 1);
        assert.deepStrictEqual(review.to, [ADMIN_A, ADMIN_B]);
        assert.deepStrictEqual(review.options, { redactRecipient: true });
        assert.ok(sentKeys().includes('review:7'));
    });
    check('review alert: login-only same-origin link, no token in it', () => {
        const link = 'https://raffle.example.test/admin/review/7';
        assert.ok(review.text.includes(link));
        assert.ok(review.html.includes(link));
        const urls = (review.text + review.html).match(/https?:\/\/[^\s"'<)]+/g) || [];
        assert.ok(urls.length > 0 && urls.every(u => u.startsWith('https://raffle.example.test/admin')), urls.join(' '));
        assert.ok(!/[?&]token=|password/i.test(review.text + review.html));
        assert.ok(/log ?in/i.test(review.text));
    });
    check('review alert: no participant data, secrets or untrusted markup', () => {
        const all = review.subject + review.text + review.html;
        for (const secret of ['private.example.test', 'my private words', 'claim-token-SECRET', 'wallet.example.test', 'approve-bearer-SECRET']) {
            assert.ok(!all.includes(secret), secret);
        }
        assert.ok(!review.html.includes('<b>Bad</b>'));
        assert.ok(review.html.includes('&lt;b&gt;Bad&lt;/b&gt;'));
        assert.ok(!review.subject.includes('Bad'));
    });
    result = await alerts.notify('review', { ticketId: 7 });
    check('duplicate key is not sent twice', () => { assert.strictEqual(result.status, 'duplicate'); assert.strictEqual(sentMail.length, 1); });

    // --- manual payout alert: never the address, never the claim token
    sentMail.length = 0;
    result = await alerts.notify('manual-payout', {
        raffleId: 31, block: 945504, prizeSats: 12345,
        address: addr('winner', 'wallet.example.test'), claimToken: 'claim-token-SECRET-1234'
    });
    const payout = sentMail[0];
    check('manual payout alert: block, prize and /admin link only', () => {
        assert.strictEqual(result.status, 'sent');
        assert.ok(payout.text.includes('945,504') || payout.text.includes('945504'));
        assert.ok(payout.text.includes('12,345') || payout.text.includes('12345'));
        assert.ok(payout.text.includes('https://raffle.example.test/admin'));
        assert.ok(!(payout.subject + payout.text + payout.html).includes('wallet.example.test'));
        assert.ok(!(payout.subject + payout.text + payout.html).includes('claim-token-SECRET'));
        assert.ok(!/\/claim\//.test(payout.text + payout.html));
    });
    sentMail.length = 0;
    result = await alerts.notify('manual-payout', { raffleId: 31, block: 945504, prizeSats: 12345 });
    check('manual payout dedup is per raffle, so address corrections cannot flood', () => { assert.strictEqual(result.status, 'duplicate'); assert.strictEqual(sentMail.length, 0); });

    // --- every other draw alert type builds and links only to /admin
    for (const [type, data] of [
        ['drawn', { block: 945504, tickets: 4, prizeSats: 500 }],
        ['draw-error', { block: 945504 }],
        ['manual-due', { block: 945504, tickets: 4 }],
        ['no-prize', { block: 945504, tickets: 4 }],
        ['missed', { block: 943488, tickets: 2 }],
        ['warning', { block: 947520, tickets: 9, auto: false }]
    ]) {
        sentMail.length = 0;
        const r = await alerts.notify(type, data);
        check(`${type} alert is built, sent and admin-linked`, () => {
            assert.strictEqual(r.status, 'sent');
            assert.strictEqual(sentMail.length, 1);
            const m = sentMail[0];
            assert.ok(m.subject.startsWith('[Reviews Raffle]'));
            assert.ok(m.text.includes('https://raffle.example.test/admin'));
            assert.ok(!/token=|claim\//.test(m.text + m.html));
        });
    }
    sentMail.length = 0;
    result = await alerts.notify('draw-error', { block: 945505, error: 'connect ECONNREFUSED nwc://secret@relay' });
    check('draw error alert text carries no raw error message', () => {
        assert.strictEqual(result.status, 'sent');
        assert.ok(!/ECONNREFUSED|nwc:/.test(sentMail[0].text + sentMail[0].html + sentMail[0].subject));
    });
    result = await alerts.notify('bogus-type', { block: 1 });
    check('unknown alert type is refused', () => assert.strictEqual(result.status, 'invalid'));
    result = await alerts.notify('review', { ticketId: 'drop table' });
    check('non-numeric id is refused', () => assert.strictEqual(result.status, 'invalid'));

    // --- failure is never recorded as delivered; the retry delivers it
    sentMail.length = 0;
    nextResult = () => ({ success: false, error: `Invalid to ${ADMIN_A} rejected` });
    let lines = await capture(async () => { result = await alerts.notify('review', { ticketId: 100, merchant: 'Cafe' }); });
    check('failed send is queued, not marked delivered', () => {
        assert.strictEqual(result.status, 'queued');
        assert.ok(!sentKeys().includes('review:100'));
        assert.strictEqual(queue().length, 1);
        assert.strictEqual(queue()[0].key, 'review:100');
    });
    check('failure log is short and never prints an address', () => {
        assert.ok(lines.length >= 1 && lines.length <= 2);
        assert.ok(lines.every(l => l.length < 300 && !l.includes(ADMIN_A) && !l.includes(ADMIN_B)), lines.join('|'));
    });
    check('queue entry holds only ids/numbers, never contact data', () => {
        const stored = db.getSetting('admin_alert_queue');
        assert.ok(!stored.includes('admin.example.test'));
    });

    sentMail.length = 0;
    result = await alerts.notify('review', { ticketId: 100, merchant: 'Cafe' });
    check('an alert already waiting for retry is not sent again by the watcher', () => {
        assert.strictEqual(result.status, 'duplicate');
        assert.strictEqual(sentMail.length, 0);
    });

    for (const [label, res] of [
        ['dev mode (mail service not configured)', () => ({ success: true, dev: true })],
        ['thrown error', () => { throw new Error('socket hang up'); }],
        ['empty result', () => undefined]
    ]) {
        nextResult = res;
        const r = await alerts.retryQueued();
        check(`retry with ${label}: still queued, never marked delivered`, () => {
            assert.strictEqual(r.sent, 0);
            assert.strictEqual(queue().length, 1);
            assert.ok(!sentKeys().includes('review:100'));
        });
    }
    check('attempts are counted', () => assert.ok(queue()[0].attempts >= 4));

    nextResult = () => ({ success: true, messageId: 'm2' });
    sentMail.length = 0;
    result = await alerts.retryQueued();
    check('retry delivers once the transport works, then clears the queue', () => {
        assert.strictEqual(result.sent, 1);
        assert.strictEqual(sentMail.length, 1);
        assert.ok(sentMail[0].text.includes('/admin/review/100'));
        assert.deepStrictEqual(queue(), []);
        assert.ok(sentKeys().includes('review:100'));
    });
    result = await alerts.retryQueued();
    check('nothing is resent afterwards', () => { assert.strictEqual(result.sent, 0); assert.strictEqual(sentMail.length, 1); });

    // --- retry is bounded: logs and attempts
    nextResult = () => ({ success: false, error: 'nope' });
    await alerts.notify('manual-payout', { raffleId: 77, block: 945504, prizeSats: 1 });
    lines = await capture(async () => { for (let i = 0; i < 40; i++) await alerts.retryQueued(); });
    check('40 failing retry cycles log only a handful of lines', () => assert.ok(lines.length <= 8, 'lines: ' + lines.length));

    const stale = queue().map(item => ({ ...item, attempts: alerts.MAX_ATTEMPTS }));
    db.setSetting('admin_alert_queue', JSON.stringify(stale));
    await capture(() => alerts.retryQueued());
    check('an alert that keeps failing is eventually dropped, not retried forever', () => assert.deepStrictEqual(queue(), []));
    check('a dropped alert is not recorded as delivered', () => assert.ok(!sentKeys().includes('manual-payout:77')));

    // --- queue is bounded
    nextResult = () => ({ success: false, error: 'down' });
    await capture(async () => { for (let i = 0; i < alerts.MAX_QUEUE + 10; i++) await alerts.notify('drawn', { block: 1000 + i, tickets: 1, prizeSats: 1 }); });
    check('queue never exceeds its cap (oldest dropped)', () => assert.strictEqual(queue().length, alerts.MAX_QUEUE));
    db.setSetting('admin_alert_queue', '[]');

    // --- concurrent identical alerts send one mail
    nextResult = () => ({ success: true });
    sentMail.length = 0;
    const both = await Promise.all([
        alerts.notify('review', { ticketId: 555 }),
        alerts.notify('review', { ticketId: 555 })
    ]);
    check('two simultaneous identical alerts send one mail', () => {
        assert.strictEqual(sentMail.length, 1);
        assert.deepStrictEqual(both.map(b => b.status).sort(), ['duplicate', 'sent']);
    });

    // --- sent list is bounded and persisted in a pre-existing setting
    check('sent list stays within its cap', () => assert.ok(sentKeys().length <= alerts.MAX_SENT_KEYS));

    // --- review flood cap
    db.setSetting('raffle_alerts_sent', '[]');
    db.setSetting('admin_alert_review_window', '');
    sentMail.length = 0;
    const floodResults = [];
    for (let i = 0; i < alerts.REVIEW_ALERTS_PER_HOUR + 3; i++) floodResults.push((await alerts.notify('review', { ticketId: 2000 + i })).status);
    check('review alerts are capped per hour', () => {
        assert.strictEqual(sentMail.length, alerts.REVIEW_ALERTS_PER_HOUR);
        assert.strictEqual(floodResults.filter(s => s === 'suppressed').length, 3);
        assert.deepStrictEqual(queue(), []);
    });
    const win = JSON.parse(db.getSetting('admin_alert_review_window'));
    db.setSetting('admin_alert_review_window', JSON.stringify({ ...win, start: Date.now() - 2 * 3600 * 1000 }));
    sentMail.length = 0;
    await alerts.notify('review', { ticketId: 3000 });
    check('after the window, the next review alert mentions the suppressed ones', () => {
        assert.strictEqual(sentMail.length, 1);
        assert.ok(/3 .*(earlier|not .*sent|suppressed)/i.test(sentMail[0].text), sentMail[0].text);
    });
    sentMail.length = 0;
    await alerts.notify('manual-payout', { raffleId: 9999, block: 1, prizeSats: 1 });
    check('payout alerts are never capped by the review flood limit', () => assert.strictEqual(sentMail.length, 1));

    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('all admin alert checks passed');
}

main().catch(err => { console.error(err); process.exit(1); }).finally(() => {
    try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
});
