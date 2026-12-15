// Manual payout mode (PAYOUT_MODE=manual): the site never sends money.
//   - LNURL-withdraw routes refuse, payInvoice is never reached
//   - the winner leaves a Lightning address, the admin is alerted by email (no address in it)
//   - Mark Paid closes the claim as 'claimed'
//   - a receive-only NWC connection is enough
// Run with: node src/tests/manual-payout.test.js

const assert = require('assert');
const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-manual-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.PAYOUT_MODE = 'manual';
process.env.ADMIN_ALERT_EMAILS = ['ops', 'admin.example.test'].join('@');
process.env.BASE_URL = 'https://raffle.example.test';

const db = require('../services/database');
const lightning = require('../services/lightning');
const email = require('../services/email');
const payoutMode = require('../services/payout-mode');
const nwc = require('../services/lightning-nwc');
const apiRoutes = require('../routes/api');

function call(port, method, route, body) {
    return new Promise((resolve, reject) => {
        const data = body === undefined ? null : JSON.stringify(body);
        const req = http.request({
            hostname: '127.0.0.1', port, path: route, method,
            headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
        }, res => {
            let out = '';
            res.setEncoding('utf8');
            res.on('data', c => { out += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: (() => { try { return JSON.parse(out); } catch (e) { return null; } })() }));
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

let failures = 0;
function check(name, fn) {
    try { fn(); console.log('ok   ' + name); }
    catch (e) { failures++; console.log('FAIL ' + name + ' :: ' + e.message); }
}
const addr = (name, domain) => name + '@' + domain;

async function main() {
    // --- mode parsing
    const keep = process.env.PAYOUT_MODE;
    const modeOf = v => { if (v === undefined) delete process.env.PAYOUT_MODE; else process.env.PAYOUT_MODE = v; return payoutMode.getPayoutMode(); };
    const warn = console.warn; console.warn = () => {};
    check('unset means auto', () => assert.strictEqual(modeOf(undefined), 'auto'));
    check('auto', () => assert.strictEqual(modeOf('auto'), 'auto'));
    check('manual, any case and spaces', () => assert.strictEqual(modeOf(' MANUAL '), 'manual'));
    check('a typo never enables automatic payments', () => assert.strictEqual(modeOf('manul'), 'manual'));
    console.warn = warn;
    process.env.PAYOUT_MODE = keep;

    // --- address validation
    const n = payoutMode.normalizeLightningAddress;
    check('address: lowercases, trims, strips lightning:', () => assert.strictEqual(n('  lightning:' + addr('Name', 'Wallet.COM') + ' '), addr('name', 'wallet.com')));
    check('address: rejects spaces, no domain dot, localhost, non-string, too long', () => {
        assert.strictEqual(n('a b' + '@' + 'wallet.com'), null);
        assert.strictEqual(n(addr('x', 'localhost')), null);
        assert.strictEqual(n('no-at-sign.com'), null);
        assert.strictEqual(n(null), null);
        assert.strictEqual(n(addr('a'.repeat(70), 'wallet.com')), null);
        assert.strictEqual(n(addr('a', 'b'.repeat(130) + '.com')), null);
        assert.strictEqual(n('<script>@x.com'), null);
    });

    // --- NWC: receive-only connection is enough in manual mode
    const fake = { getInfo: async () => ({ methods: ['get_info', 'make_invoice', 'lookup_invoice'], alias: 't' }), close() {} };
    nwc.setClientForTests(fake);
    process.env.PAYOUT_MODE = 'manual';
    const manualInfo = await nwc.getInfo();
    check('manual mode: receive-only connection has nothing missing', () => { assert.deepStrictEqual(manualInfo.missing, []); assert.strictEqual(manualInfo.canPay, false); });
    process.env.PAYOUT_MODE = 'auto';
    const autoInfo = await nwc.getInfo();
    check('auto mode: pay_invoice still required', () => assert.deepStrictEqual(autoInfo.missing, ['pay_invoice']));
    nwc.setClientForTests(null);
    process.env.PAYOUT_MODE = 'manual';

    // --- routes
    let payCalls = 0;
    lightning.payInvoice = async () => { payCalls += 1; return { payment_hash: 'x' }; };
    lightning.decodePayReq = async () => ({ num_satoshis: '100' });
    const alerts = [];
    email.sendEmail = async (to, subject, html, text) => { alerts.push({ to, subject, text, html }); return { success: true, messageId: 'm' }; };

    const app = express();
    app.use(express.json());
    app.use('/api', apiRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    const port = server.address().port;

    try {
        await db.initializeDatabase();
        db.setSetting('raffle_fund_sats', '100');
        const raffle = db.createRaffle(940001, 'manual-hash', 1, 0, null, 100, 100, 'manual-token', '2030-01-01T00:00:00.000Z');

        const params = await call(port, 'GET', '/api/lnurl/withdraw/manual-token');
        check('LNURL-withdraw parameters refused in manual mode', () => { assert.strictEqual(params.status, 400); assert.strictEqual(params.json.status, 'ERROR'); });
        const cb = await call(port, 'GET', '/api/lnurl/withdraw/manual-token/callback?k1=manual-token&pr=lnbc1fake');
        check('LNURL-withdraw callback refused, nothing paid', () => { assert.strictEqual(cb.json.status, 'ERROR'); assert.strictEqual(payCalls, 0); });
        check('claim stays pending', () => assert.strictEqual(db.findRaffleByClaimToken('manual-token').claim_status, 'pending'));

        const bad = await call(port, 'POST', '/api/claim/manual-token/manual-payout', { lightningAddress: 'not an address' });
        check('invalid address is 400', () => assert.strictEqual(bad.status, 400));
        const missing = await call(port, 'POST', '/api/claim/nope/manual-payout', { lightningAddress: addr('a', 'wallet.com') });
        check('unknown token is 404', () => assert.strictEqual(missing.status, 404));

        const ok = await call(port, 'POST', '/api/claim/manual-token/manual-payout', { lightningAddress: addr('Winner', 'Wallet.com') });
        await new Promise(r => setTimeout(r, 20));
        const row = db.findRaffleByClaimToken('manual-token');
        check('valid address accepted and stored lowercase', () => {
            assert.strictEqual(ok.status, 200);
            assert.strictEqual(ok.json.success, true);
            assert.strictEqual(row.manual_payout_address, addr('winner', 'wallet.com'));
            assert.ok(row.manual_payout_requested_at);
        });
        check('response carries no-store and no-referrer', () => {
            assert.strictEqual(ok.headers['cache-control'], 'no-store');
            assert.strictEqual(ok.headers['referrer-policy'], 'no-referrer');
        });
        check('admin email alert sent once, without the address', () => {
            assert.strictEqual(alerts.length, 1);
            assert.deepStrictEqual(alerts[0].to, [process.env.ADMIN_ALERT_EMAILS]);
            assert.ok(alerts[0].text.includes('https://raffle.example.test/admin'));
            assert.ok(!(alerts[0].subject + alerts[0].text + alerts[0].html).includes('wallet.com'));
            assert.ok(!(alerts[0].text + alerts[0].html).includes('manual-token'));
        });
        check('claim is still pending (nothing paid)', () => { assert.strictEqual(row.claim_status, 'pending'); assert.ok(!row.paid_at); });

        const fix = await call(port, 'POST', '/api/claim/manual-token/manual-payout', { lightningAddress: addr('winner2', 'wallet.com') });
        check('winner can correct the address while unpaid', () => { assert.strictEqual(fix.status, 200); assert.strictEqual(db.findRaffleByClaimToken('manual-token').manual_payout_address, addr('winner2', 'wallet.com')); });
        await new Promise(r => setTimeout(r, 20));
        check('a correction does not send a second alert for the same raffle', () => assert.strictEqual(alerts.length, 1));

        // expiry must not strip a winner who already asked
        db.setSetting('raffle_fund_sats', '100');
        const lapsedAsked = db.createRaffle(940010, 'lapsed-1', 1, 0, null, 100, 100, 'lapsed-token-1', '2000-01-01T00:00:00.000Z');
        db.setSetting('raffle_fund_sats', '100');
        const lapsedSilent = db.createRaffle(940011, 'lapsed-2', 1, 0, null, 100, 100, 'lapsed-token-2', '2000-01-01T00:00:00.000Z');
        db.requestManualPayout(lapsedAsked.id, addr('asked', 'wallet.com'));
        check('expiry sweep skips a winner who asked, keeps the silent one', () => {
            const ids = db.getExpiredUnclaimedRaffles().map(r => r.id);
            assert.ok(!ids.includes(lapsedAsked.id));
            assert.ok(ids.includes(lapsedSilent.id));
        });

        // admin marks it paid
        const paid = db.markRaffleManuallyPaid(raffle.id);
        const after = db.findRaffleByClaimToken('manual-token');
        check('mark paid closes the claim as claimed + paid', () => {
            assert.strictEqual(paid.changed, true);
            assert.strictEqual(after.claim_status, 'claimed');
            assert.strictEqual(after.payment_status, 'paid');
            assert.ok(after.paid_at);
        });
        const late = await call(port, 'POST', '/api/claim/manual-token/manual-payout', { lightningAddress: addr('late', 'wallet.com') });
        check('address cannot change after payment', () => { assert.strictEqual(late.status, 409); assert.strictEqual(db.findRaffleByClaimToken('manual-token').manual_payout_address, addr('winner2', 'wallet.com')); });
        check('second mark-paid is a no-op', () => assert.strictEqual(db.markRaffleManuallyPaid(raffle.id).changed, false));

        // expired, never requested
        db.setSetting('raffle_fund_sats', '100');
        const old = db.createRaffle(940002, 'manual-hash-2', 1, 0, null, 100, 100, 'manual-token-2', '2000-01-01T00:00:00.000Z');
        const exp = await call(port, 'POST', '/api/claim/manual-token-2/manual-payout', { lightningAddress: addr('w', 'wallet.com') });
        check('expired link without a request is refused', () => assert.strictEqual(exp.status, 400));

        // processing claim must not accept a manual request
        db.setSetting('raffle_fund_sats', '100');
        const busy = db.createRaffle(940003, 'manual-hash-3', 1, 0, null, 100, 100, 'manual-token-3', '2030-01-01T00:00:00.000Z');
        db.reserveRaffleClaim(busy.id);
        const proc = await call(port, 'POST', '/api/claim/manual-token-3/manual-payout', { lightningAddress: addr('w', 'wallet.com') });
        check('a claim in processing is refused', () => assert.strictEqual(proc.status, 409));

        // auto mode keeps the endpoint closed
        process.env.PAYOUT_MODE = 'auto';
        const wrongMode = await call(port, 'POST', '/api/claim/manual-token-3/manual-payout', { lightningAddress: addr('w', 'wallet.com') });
        check('manual-payout endpoint is closed in auto mode', () => assert.strictEqual(wrongMode.status, 400));
        check('payInvoice was never called', () => assert.strictEqual(payCalls, 0));

        // claim page rendering
        const ejs = require('ejs');
        const view = path.join(__dirname, '..', 'views', 'claim.ejs');
        const pending = { claim_status: 'pending', claim_token: 'tok', prize_amount_sats: 100, manual_payout_address: null, manual_payout_requested_at: null };
        const manualHtml = await ejs.renderFile(view, { raffle: pending, lnurlEncoded: 'LNURL1X', payoutMode: 'manual', error: null });
        check('manual claim page shows the address form, not the QR', () => {
            assert.ok(manualHtml.includes('id="manual-form"'));
            assert.ok(!manualHtml.includes('LNURL1X'));
            assert.ok(!manualHtml.includes('Scan to Claim'));
        });
        const askedHtml = await ejs.renderFile(view, { raffle: { ...pending, manual_payout_address: addr('asked', 'wallet.com'), manual_payout_requested_at: '2026-12-12 10:00:00' }, lnurlEncoded: 'LNURL1X', payoutMode: 'manual', error: null });
        check('manual claim page confirms a saved address', () => assert.ok(askedHtml.includes('We have your Lightning address') && askedHtml.includes(addr('asked', 'wallet.com')) && !/id="manual-done" class="hidden/.test(askedHtml)));
        const autoHtml = await ejs.renderFile(view, { raffle: pending, lnurlEncoded: 'LNURL1X', payoutMode: 'auto', error: null });
        check('auto mode claim page still shows the QR claim', () => assert.ok(autoHtml.includes('Scan to Claim') && !autoHtml.includes('id="manual-form"')));
    } finally {
        server.close();
        try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
    }

    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('all manual-payout tests passed');
    process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
