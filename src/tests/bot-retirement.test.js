// Telegram bot retirement: the bot, webhook, participant linking and the
// admin invite / one-tap approval paths are gone, and the real routes raise
// admin email alerts instead. Also checks the retired token no longer opens
// anything. No mail is sent and no network is used.
// Run with: node src/tests/bot-retirement.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-retire-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.ADMIN_PASSWORD = 'correct horse battery staple';
process.env.BASE_URL = 'https://raffle.example.test';
process.env.ADMIN_ALERT_EMAILS = ['ops', 'admin.example.test'].join('@');
// An old deployment may still carry these. They must not authenticate anything.
process.env.TELEGRAM_APPROVE_TOKEN = 'approve-token-for-the-test-0123456789';
process.env.TELEGRAM_BOT_TOKEN = 'bot-token-for-the-test';
process.env.PAYOUT_MODE = 'manual';

const db = require('../services/database');
const email = require('../services/email');
const bitcoin = require('../services/bitcoin');
const auth = require('../services/auth');

const SRC = path.join(__dirname, '..');
let failures = 0;
function check(name, ok, detail) {
    if (ok) console.log('ok   ' + name);
    else { failures++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out); else out.push(full);
    }
    return out;
}
const read = file => fs.readFileSync(file, 'utf8');

function buildApp() {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.set('view engine', 'ejs');
    app.set('views', path.join(SRC, 'views'));
    app.locals.seo = require('../services/seo');
    Object.assign(app.locals, require('../services/html-escape').locals);
    const location = { slug: 'roatan', name: 'Roatan', isDefault: true };
    app.use((req, res, next) => {
        res.locals.location = location;
        res.locals.allLocations = [location];
        res.locals.canonicalPath = req.path;
        res.locals.contact = { telegramUrl: '', telegramLabel: '', email: '', whatsappUrl: '', whatsappLabel: '', hasAny: false };
        next();
    });
    app.use('/api', require('../routes/api'));
    app.use('/api/admin', require('../routes/admin'));
    app.use('/', require('../routes/pages'));
    return app;
}

function cookieFrom(response) {
    const raw = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie')];
    const line = raw.find(c => c && c.startsWith(auth.COOKIE_NAME + '='));
    return line ? line.split(';')[0] : null;
}

async function main() {
    // --- static: the bot code is gone
    check('telegram service files are deleted', !fs.existsSync(path.join(SRC, 'services', 'telegram.js')) && !fs.existsSync(path.join(SRC, 'services', 'telegram-link.js')));
    const forbidden = /api\.telegram\.org|TELEGRAM_(BOT|CHAT|APPROVE|WEBHOOK)|\/telegram\/(webhook|link|invite|chats)|quick-(approve|reject)|CoraTelegramBot|extra_telegram_chats|telegram_(link|invite)_pins|pending_telegram_message|notifyTicketDecision|require\(['"]\.\.?\/(services\/)?telegram/;
    const offenders = walk(SRC)
        .filter(f => /\.(js|ejs)$/.test(f) && !f.includes(path.join('src', 'tests')))
        .filter(f => forbidden.test(read(f)))
        .map(f => path.relative(SRC, f));
    check('no source or view still reaches the bot, webhook or one-tap links', offenders.length === 0, offenders.join(', '));
    check('index.js registers no webhook and has no bot client', !/webhook|telegram\.(send|notify|get|deliver)|services\/telegram/i.test(read(path.join(SRC, 'index.js'))));
    check('database no longer exposes participant chat-id helpers', typeof db.setUserTelegramChatId === 'undefined' && typeof db.getUserTelegramStatus === 'undefined');
    check('historic users.telegram_chat_id column is kept (no migration)', /ADD COLUMN telegram_chat_id/.test(read(path.join(SRC, 'services', 'database.js'))));
    const submitView = read(path.join(SRC, 'views', 'submit.ejs'));
    const adminView = read(path.join(SRC, 'views', 'admin.ejs'));
    const reviewView = read(path.join(SRC, 'views', 'admin-review.ejs'));
    check('submit form has no Connect Telegram UI', !/connectTelegram|telegramLinked|Connect Telegram|link-status/.test(submitView));
    check('admin dashboard has no bot panel', !/telegramPanel|Telegram Notifications|CoraTelegramBot|userinfobot/.test(adminView));
    check('admin review page has no approval bearer', !/approveToken|quick-/.test(reviewView));
    check('optional public contact link is kept', /contact\.telegramUrl/.test(read(path.join(SRC, 'views', 'layout.ejs'))) && /contact_telegram/.test(read(path.join(SRC, 'routes', 'admin.js'))) && /contactTelegram/.test(adminView));

    await db.initializeDatabase();
    const server = http.createServer(buildApp()).listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (p, options = {}) => fetch(base + p, { redirect: 'manual', ...options });
    const pw = { 'X-Admin-Password': process.env.ADMIN_PASSWORD };
    const tok = process.env.TELEGRAM_APPROVE_TOKEN;

    const mail = [];
    email.sendEmail = async (to, subject, html, text, options) => { mail.push({ to, subject, html, text, options }); return { success: true, messageId: 'm' }; };

    try {
        const user = db.createUser('quick@example.test', null, 'optout-token-quick-0001');
        const ticket = db.createTicket(user.id || user, 'https://maps.app.goo.gl/abc', null, 'Cafe', 1, 1, 1, 'roatan');
        const ticketId = ticket.id || ticket;
        const isPending = () => db.getTicketById(ticketId).is_valid !== 1 && !db.getTicketById(ticketId).validation_reason;

        // --- participant linking and the webhook are unreachable
        let r = await call('/api/telegram/link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'quick@example.test' }) });
        check('POST /api/telegram/link is gone', r.status === 404);
        r = await call('/api/telegram/link-status?email=quick@example.test');
        check('GET /api/telegram/link-status is gone', r.status === 404);
        check('no linking email was sent', mail.length === 0);

        // --- one-tap links: the token opens nothing, even with the old env still set
        for (const action of ['approve', 'reject']) {
            for (const method of ['GET', 'POST']) {
                const url = `/api/admin/tickets/${ticketId}/quick-${action}?token=${encodeURIComponent(tok)}`;
                const opts = { method, headers: { 'Content-Type': 'application/json', 'X-Approve-Token': tok }, ...(method === 'POST' ? { body: JSON.stringify({ token: tok }) } : {}) };
                r = await call(url, opts);
                check(`${method} quick-${action} with the retired token is refused`, r.status === 401, 'status ' + r.status);
                check(`${method} quick-${action} with the retired token changes nothing`, isPending());
                r = await call(url, { ...opts, headers: { ...opts.headers, ...pw } });
                check(`${method} quick-${action} no longer exists even for the admin`, r.status === 404, 'status ' + r.status);
                check(`${method} quick-${action} as admin changes nothing`, isPending());
            }
        }

        // --- admin invite / chat management routes are gone
        for (const [method, route] of [['GET', '/api/admin/telegram/invite'], ['POST', '/api/admin/telegram/invite'], ['GET', '/api/admin/telegram/chats'], ['POST', '/api/admin/telegram/chats'], ['DELETE', '/api/admin/telegram/chats/123']]) {
            r = await call(route, { method, headers: { 'Content-Type': 'application/json', ...pw }, ...(method === 'POST' ? { body: JSON.stringify({ chatId: '123' }) } : {}) });
            check(`${method} ${route} is gone for the admin`, r.status === 404, 'status ' + r.status);
        }
        const savedSettings = db.getSetting('extra_telegram_chats');
        check('no chat ids were stored by the retired routes', !savedSettings);

        // --- review page: a URL token is not a credential any more
        r = await call(`/admin/review/${ticketId}?token=${encodeURIComponent(tok)}`);
        let html = await r.text();
        check('review page with the retired token shows the login form', r.status === 200 && /type="password"/.test(html) && !html.includes('Cafe') && !html.includes(tok));
        r = await call(`/admin/review/${ticketId}`);
        html = await r.text();
        check('review page without a session shows the login form', /type="password"/.test(html));
        r = await call('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }) });
        const cookie = cookieFrom(r);
        r = await call(`/admin/review/${ticketId}`, { headers: { Cookie: cookie } });
        html = await r.text();
        check('review page with an admin session works and embeds no bearer', r.status === 200 && html.includes('Cafe') && !html.includes(tok) && !/quick-(approve|reject)/.test(html));

        // --- real review submission raises an admin email alert
        bitcoin.getCurrentBlockHeight = async () => 940000;
        mail.length = 0;
        const person = ['visitor', 'private.example.test'].join('@');
        r = await call('/api/submit', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: person, reviewLink: 'https://maps.app.goo.gl/xyz', reviewText: 'my private words', triedBitcoin: true, merchantAccepted: true, merchantName: 'Test Cafe', locationSlug: 'roatan' })
        });
        const submitted = await r.json();
        await new Promise(res => setTimeout(res, 50));
        const alertMail = mail.filter(m => /new review/i.test(m.subject));
        check('review submission succeeds', r.status === 200 && submitted.success === true, JSON.stringify(submitted));
        check('review submission sends exactly one admin alert', alertMail.length === 1, 'alerts: ' + alertMail.length);
        if (alertMail.length === 1) {
            const m = alertMail[0];
            const all = m.subject + m.text + m.html;
            check('alert goes to ADMIN_ALERT_EMAILS only', Array.isArray(m.to) && m.to.length === 1 && m.to[0] === process.env.ADMIN_ALERT_EMAILS);
            check('alert links to /admin/review/<id> on this origin', /https:\/\/raffle\.example\.test\/admin\/review\/\d+/.test(m.text));
            check('alert has no participant email or review text', !all.includes('private.example.test') && !all.includes('my private words'));
            check('alert has no token or password', !/token|password/i.test(all.replace(/login/gi, '')));
        }
        // Registration mail for a new participant is still sent by the existing code path
        check('registration email path is untouched', typeof email.sendRegistrationEmail === 'function' && typeof email.sendWinnerEmail === 'function');

        // --- manual payout request raises an alert without the address
        mail.length = 0;
        db.setSetting('raffle_fund_sats', '100');
        const raffle = db.createRaffle(940777, 'hash-retire', 1, 0, null, 100, 100, 'claimtoken-retire-000000000000000000000001', '2030-01-01T00:00:00.000Z');
        const wallet = ['winner', 'wallet.example.test'].join('@');
        r = await call('/api/claim/claimtoken-retire-000000000000000000000001/manual-payout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lightningAddress: wallet }) });
        await new Promise(res => setTimeout(res, 50));
        const payoutMail = mail.filter(m => /payout|payment|winner/i.test(m.subject));
        check('payout request accepted', r.status === 200);
        check('exactly one payout alert', payoutMail.length === 1, 'alerts: ' + payoutMail.length);
        if (payoutMail.length === 1) {
            const all = payoutMail[0].subject + payoutMail[0].text + payoutMail[0].html;
            check('payout alert has no address, claim token or claim link', !all.includes('wallet.example.test') && !all.includes('claimtoken-retire') && !/\/claim\//.test(all));
            check('payout alert links to /admin', payoutMail[0].text.includes('https://raffle.example.test/admin'));
        }
        check('payout state is exactly what it was before this change', db.findRaffleByClaimToken('claimtoken-retire-000000000000000000000001').manual_payout_address === wallet && db.findRaffleByClaimToken('claimtoken-retire-000000000000000000000001').claim_status === 'pending');

        // --- a failing mail transport must not break the request, and is retried
        mail.length = 0;
        email.sendEmail = async () => { throw new Error('mail transport down'); };
        db.setSetting('raffle_fund_sats', '50');
        const failedRaffle = db.createRaffle(940778, 'hash-retire-2', 1, 0, null, 50, 50, 'claimtoken-retire-000000000000000000000002', '2030-01-01T00:00:00.000Z');
        const quiet = console.warn; const loud = console.error; const spy = [];
        console.warn = console.error = (...a) => spy.push(a.join(' '));
        r = await call('/api/claim/claimtoken-retire-000000000000000000000002/manual-payout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lightningAddress: wallet }) });
        await new Promise(res => setTimeout(res, 50));
        console.warn = quiet; console.error = loud;
        check('request still succeeds when the alert cannot be sent', r.status === 200);
        const queued = JSON.parse(db.getSetting('admin_alert_queue') || '[]');
        const sentKeys = JSON.parse(db.getSetting('raffle_alerts_sent') || '[]');
        check('undelivered payout alert is queued for retry and not marked delivered', queued.some(q => q.key === `manual-payout:${failedRaffle.id}`) && !sentKeys.includes(`manual-payout:${failedRaffle.id}`));
        check('transport failure logs do not print the admin address or winner address', spy.every(l => !l.includes('wallet.example.test') && !l.includes(process.env.ADMIN_ALERT_EMAILS)));
    } finally {
        server.close();
        try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
    }

    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('all bot retirement checks passed');
    process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
