// Admin request safety and claim states, through a real Express app:
// cookie-authenticated mutations must come from this site; a password in the
// URL no longer logs in; password change ends other sessions; Telegram quick
// links and the opt-out link do nothing on GET; claim pages tell the truth.
// Run with: node src/tests/admin-csrf.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-csrf-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.ADMIN_PASSWORD = 'correct horse battery staple';
process.env.TELEGRAM_APPROVE_TOKEN = 'approve-token-for-the-test-0123456789';
process.env.BASE_URL = 'https://raffle.example.test';

const db = require('../services/database');
const auth = require('../services/auth');

let failures = 0;
function check(name, ok, detail) {
    if (ok) console.log('ok   ' + name);
    else { failures++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

function buildApp() {
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.set('view engine', 'ejs');
    app.set('views', path.join(__dirname, '..', 'views'));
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
    await db.initializeDatabase();
    const server = http.createServer(buildApp()).listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (p, options = {}) => fetch(base + p, { redirect: 'manual', ...options });
    const json = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    try {
        // --- login, cookie
        let r = await call('/api/admin/login', json({ password: 'wrong' }));
        check('wrong password is refused', r.status === 401);
        r = await call('/api/admin/login', json({ password: process.env.ADMIN_PASSWORD }));
        const cookie = cookieFrom(r);
        check('correct password gives a session cookie', r.status === 200 && !!cookie);
        check('session cookie lasts 7 days', /Max-Age=604800/.test(r.headers.get('set-cookie')));

        // --- password in the URL no longer logs in
        r = await call('/admin?password=' + encodeURIComponent(process.env.ADMIN_PASSWORD));
        check('/admin?password= does not log in', r.status === 200 && !cookieFrom(r) && /password/i.test(await r.text()));
        r = await call('/api/admin/settings?password=' + encodeURIComponent(process.env.ADMIN_PASSWORD));
        check('API with ?password= is unauthorized', r.status === 401);
        r = await call('/api/admin/settings', { headers: { 'X-Admin-Password': process.env.ADMIN_PASSWORD } });
        check('X-Admin-Password header still works for scripts', r.status === 200);

        // --- CSRF: mutating admin request with the cookie
        const mutate = (extra) => call('/api/admin/raffle/999999/mark-paid', { method: 'POST', headers: { Cookie: cookie, ...extra } });
        r = await mutate({ Origin: 'https://evil.example' });
        check('cross-site Origin is refused', r.status === 403);
        r = await mutate({});
        check('no Origin, Referer or Sec-Fetch-Site is refused', r.status === 403);
        r = await mutate({ 'Sec-Fetch-Site': 'cross-site' });
        check('Sec-Fetch-Site cross-site is refused', r.status === 403);
        r = await mutate({ 'Sec-Fetch-Site': 'same-site', Origin: base });
        check('Sec-Fetch-Site same-site (a sibling subdomain) is refused', r.status === 403);
        r = await mutate({ Referer: 'https://evil.example/page' });
        check('cross-site Referer is refused', r.status === 403);
        r = await mutate({ Origin: base });
        check('same Origin is accepted', r.status === 200);
        r = await mutate({ Origin: 'https://raffle.example.test' });
        check('Origin equal to BASE_URL is accepted', r.status === 200);
        r = await mutate({ 'Sec-Fetch-Site': 'same-origin' });
        check('Sec-Fetch-Site same-origin is accepted', r.status === 200);
        r = await call('/api/admin/settings', { headers: { Cookie: cookie } });
        check('GET with the cookie needs no origin', r.status === 200);
        r = await call('/api/admin/raffle/999999/mark-paid', { method: 'POST', headers: { 'X-Admin-Password': process.env.ADMIN_PASSWORD } });
        check('script with the password header needs no origin', r.status === 200);

        // --- changing the password ends other sessions
        const other = cookie;
        r = await call('/api/admin/change-password', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: base }, body: JSON.stringify({ currentPassword: process.env.ADMIN_PASSWORD, newPassword: 'a brand new passphrase' }) });
        const fresh = cookieFrom(r);
        check('password change succeeds and issues a new cookie', r.status === 200 && !!fresh && fresh !== other);
        r = await call('/api/admin/settings', { headers: { Cookie: other } });
        check('the old session is signed out', r.status === 401);
        r = await call('/api/admin/settings', { headers: { Cookie: fresh } });
        check('the new session works', r.status === 200);

        // --- login attempts are limited
        let last = 0;
        for (let i = 0; i < 12; i++) last = (await call('/api/admin/login', json({ password: 'nope-' + i }))).status;
        check('repeated failed logins are rate limited', last === 429, 'last status ' + last);

        // --- Telegram quick links
        const user = db.createUser('quick@example.test', null, 'optout-token-quick-0001');
        const ticket = db.createTicket(user.id || user, 'https://maps.app.goo.gl/abc', null, '<b>Bad</b> Cafe', 1, 1, 1, 'roatan');
        const ticketId = ticket.id || ticket;
        const tok = encodeURIComponent(process.env.TELEGRAM_APPROVE_TOKEN);
        const pending = () => db.getTicketById(ticketId);
        r = await call(`/api/admin/tickets/${ticketId}/quick-approve?token=${tok}`);
        let html = await r.text();
        check('GET quick-approve shows a confirmation and changes nothing', r.status === 200 && /<form method="POST"/.test(html) && pending().is_valid !== 1);
        check('merchant name is escaped on the confirmation page', !html.includes('<b>Bad</b>') && html.includes('&lt;b&gt;Bad&lt;/b&gt;'));
        r = await call(`/api/admin/tickets/${ticketId}/quick-approve?token=wrong`);
        check('GET with a wrong token is refused', r.status === 401);
        r = await call(`/api/admin/tickets/${ticketId}/quick-approve`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'token=wrong' });
        check('POST with a wrong token is refused and changes nothing', r.status === 401 && pending().is_valid !== 1);
        r = await call(`/api/admin/tickets/${ticketId}/quick-approve`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'token=' + tok });
        html = await r.text();
        check('POST with the token approves', r.status === 200 && pending().is_valid === 1 && !html.includes('<b>Bad</b>'));
        r = await call(`/api/admin/tickets/${ticketId}/quick-reject`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: process.env.TELEGRAM_APPROVE_TOKEN }) });
        check('POST quick-reject takes a JSON body token', r.status === 200 && pending().is_valid === 0);

        // --- opt-out link
        const optUser = db.createUser('leave@example.test', null, 'optout-token-leave-0002');
        const active = () => db.findUserByOptOutToken('optout-token-leave-0002').is_active;
        r = await call('/opt-out/optout-token-leave-0002');
        html = await r.text();
        check('GET opt-out asks for confirmation and removes nobody', r.status === 200 && /<form method="POST" action="\/opt-out\/optout-token-leave-0002"/.test(html) && active());
        r = await call('/opt-out/optout-token-leave-0002', { method: 'POST' });
        check('POST opt-out removes the person', r.status === 200 && !active());
        r = await call('/opt-out/no-such-token', { method: 'POST' });
        check('POST opt-out with an unknown token is a 404', r.status === 404);
        void optUser;

        // --- claim page states
        let blockNo = 880000;
        db.setSetting('raffle_fund_sats', '100000');
        const newRaffle = token => {
            const fund = parseInt(db.getSetting('raffle_fund_sats'), 10);
            const created = db.createRaffle(blockNo++, 'hash-' + token, 1, 0, ticketId, 500, fund, token, new Date(Date.now() + 86400000).toISOString());
            return db.findRaffleByClaimToken(token).id || created.id;
        };
        const claimHtml = async token => (await call('/claim/' + token)).text();

        const expiredId = newRaffle('claimtoken-expired-0000000000000000000001');
        db.markRaffleClaimExpired(expiredId);
        html = await claimHtml('claimtoken-expired-0000000000000000000001');
        check('an expired claim says it expired', /Claim Expired/.test(html));
        check('an expired claim no longer says the prize was returned to the fund', !/returned to the raffle fund/.test(html));

        const legacyId = newRaffle('claimtoken-legacy-0000000000000000000002');
        db.markRaffleClaimExpired(legacyId);
        db.markRafflePaid(legacyId);
        html = await claimHtml('claimtoken-legacy-0000000000000000000002');
        check('a paid raffle that an older version left as expired shows as paid', /Prize Paid/.test(html) && !/Claim Expired/.test(html));

        const paidId = newRaffle('claimtoken-paid-00000000000000000000000003');
        r = await call(`/api/admin/raffle/${paidId}/mark-paid`, { method: 'POST', headers: { 'X-Admin-Password': 'a brand new passphrase' } });
        check('mark-paid on a pending claim succeeds', r.status === 200);
        check('mark-paid closes the claim as claimed, not expired', db.findRaffleByClaimToken('claimtoken-paid-00000000000000000000000003').claim_status === 'claimed');
        html = await claimHtml('claimtoken-paid-00000000000000000000000003');
        check('and the winner sees the prize as claimed', /Prize Claimed|Prize Paid/.test(html) && !/Claim Expired/.test(html));
    } finally {
        server.close();
    }

    try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('admin csrf tests passed');
    process.exit(0);
}

main().catch(error => { console.error(error); process.exit(1); });
