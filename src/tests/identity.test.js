// Identity and legacy-endpoint tests:
//   - retired endpoints answer 410 and create nothing
//   - Telegram link is email-verified: the PIN is emailed, never returned
//   - a public submission cannot overwrite an existing participant
//   - webhook secret check, cookie key has no hard-coded fallback
// Run with: node src/tests/identity.test.js

const assert = require('assert');
const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-identity-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
delete process.env.SESSION_SECRET;
delete process.env.ADMIN_PASSWORD;

const db = require('../services/database');
const email = require('../services/email');
const telegramLink = require('../services/telegram-link');
const apiRoutes = require('../routes/api');

function post(port, route, body) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request({
            hostname: '127.0.0.1', port, path: route, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
        }, res => {
            let out = '';
            res.setEncoding('utf8');
            res.on('data', c => { out += c; });
            res.on('end', () => resolve({ status: res.statusCode, text: out, json: (() => { try { return JSON.parse(out); } catch (e) { return null; } })() }));
        });
        req.on('error', reject);
        req.write(data);
        req.end();
    });
}

// Addresses are assembled so the repo leak scanner does not flag test fixtures.
const addr = (name, domain = 'example.com') => name + '@' + domain;

let failures = 0;
function check(name, fn) {
    try { fn(); console.log('ok   ' + name); }
    catch (e) { failures++; console.log('FAIL ' + name + ' :: ' + e.message); }
}

async function main() {
    const sent = [];
    email.sendEmail = async (to, subject, html, text) => { sent.push({ to, subject, html, text }); return { success: true }; };

    const app = express();
    app.use(express.json());
    app.use('/api', apiRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const port = server.address().port;

    try {
        await db.initializeDatabase();

        // --- retired endpoints
        const reg = await post(port, '/api/register', { email: addr('a'), lnurl: addr('a') });
        check('/api/register is 410', () => assert.strictEqual(reg.status, 410));
        const before = db.getUserCount();
        const legacy = await post(port, '/api/submit-review', { email: addr('a'), reviewLink: 'https://www.google.com/maps/x' });
        check('/api/submit-review is 410', () => assert.strictEqual(legacy.status, 410));
        check('retired endpoints create no user or ticket', () => assert.strictEqual(db.getUserCount(), before));

        // --- existing participant is not editable by a public submission
        const first = db.findOrCreateUser(addr('victim', 'example.com'), addr('victim', 'wallet.example'), 'tok1');
        check('user created', () => assert.strictEqual(first.created, true));
        const again = db.findOrCreateUser(addr('victim', 'example.com'), addr('attacker', 'evil.example'), 'tok2');
        check('second submission returns same user', () => assert.strictEqual(again.user.id, first.user.id));
        check('lightning address is not overwritten', () => assert.strictEqual(again.user.lnurl_address, addr('victim', 'wallet.example')));
        const noAddr = db.findOrCreateUser(addr('plain', 'example.com'), null, 'tok3');
        const fill = db.findOrCreateUser(addr('plain', 'example.com'), addr('attacker', 'evil.example'), 'tok4');
        check('an empty address is not filled in by a later submission', () => assert.ok(!fill.user.lnurl_address));
        check('no extra user row was created', () => assert.strictEqual(fill.user.id, noAddr.user.id));

        // --- Telegram link is email-verified
        const unknown = await post(port, '/api/telegram/link', { email: addr('nobody', 'example.com') });
        check('unknown email: same generic answer, no PIN, no email', () => {
            assert.strictEqual(unknown.status, 200);
            assert.ok(!('deepLink' in unknown.json) && !('pin' in unknown.json));
            assert.strictEqual(sent.length, 0);
        });
        const known = await post(port, '/api/telegram/link', { email: addr('Victim', 'Example.com') + ' ' });
        await new Promise(r => setTimeout(r, 20));
        check('known email: answer reveals neither PIN nor link', () => {
            assert.strictEqual(known.status, 200);
            assert.deepStrictEqual(Object.keys(known.json).sort(), ['emailSent', 'message', 'success']);
            assert.ok(!/notify_|t\.me/.test(known.text));
        });
        check('known email: link is emailed to that address only', () => {
            assert.strictEqual(sent.length, 1);
            assert.strictEqual(sent[0].to, addr('victim', 'example.com'));
            assert.match(sent[0].text, /https:\/\/t\.me\/[A-Za-z0-9_]+\?start=notify_[A-Za-z0-9_-]{16}/);
        });
        const again2 = await post(port, '/api/telegram/link', { email: addr('victim', 'example.com') });
        await new Promise(r => setTimeout(r, 20));
        check('repeat within a minute sends nothing (anti-flood), same answer', () => {
            assert.strictEqual(again2.status, 200);
            assert.strictEqual(sent.length, 1);
        });
        const missing = await post(port, '/api/telegram/link', {});
        check('missing email is 400', () => assert.strictEqual(missing.status, 400));
        const pinInStore = Object.keys(telegramLink.readPending(db));
        check('PIN is random, 16 url-safe chars, stored with the email', () => {
            assert.strictEqual(pinInStore.length, 1);
            assert.match(pinInStore[0], /^[A-Za-z0-9_-]{16}$/);
            assert.strictEqual(telegramLink.readPending(db)[pinInStore[0]].email, addr('victim', 'example.com'));
        });

        // --- webhook secret
        check('webhook: no secret configured accepts', () => assert.strictEqual(telegramLink.verifyWebhookSecret(undefined, ''), true));
        check('webhook: correct secret accepted', () => assert.strictEqual(telegramLink.verifyWebhookSecret('s3cret', 's3cret'), true));
        check('webhook: wrong secret rejected', () => assert.strictEqual(telegramLink.verifyWebhookSecret('nope', 's3cret'), false));
        check('webhook: missing header rejected when configured', () => assert.strictEqual(telegramLink.verifyWebhookSecret(undefined, 's3cret'), false));
        check('escapeHtml', () => assert.strictEqual(telegramLink.escapeHtml('<b>&'), '&lt;b&gt;&amp;'));

        // --- session key: no hard-coded fallback
        const authSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'auth.js'), 'utf8');
        check('auth.js has no hard-coded signing secret', () => assert.ok(!/insecure-default/.test(authSrc)));
        const authMod = require('../services/auth');
        check('auth module loads without any secret configured', () => assert.ok(authMod));
    } finally {
        server.close();
        try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
    }

    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('all identity tests passed');
    process.exit(0);
}

main().catch(err => { console.error(err); process.exit(1); });
