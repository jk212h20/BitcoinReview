const assert = require('assert');
const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');

process.env.DATABASE_PATH = path.join(os.tmpdir(), `bitcoin-review-admin-payout-${process.pid}-${Date.now()}.db`);
process.env.ADMIN_PASSWORD = 'test-admin-password';

const db = require('../services/database');
const lightning = require('../services/lightning');
const adminRoutes = require('../routes/admin');

function post(port, requestPath) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1', port, path: requestPath, method: 'POST',
            headers: { 'x-admin-password': process.env.ADMIN_PASSWORD, 'content-type': 'application/json', 'content-length': 2 }
        }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => resolve({ statusCode: res.statusCode, body: body ? JSON.parse(body) : {} }));
        });
        req.on('error', reject);
        req.end('{}');
    });
}

let counter = 0;
function newRaffle() {
    counter += 1;
    const user = db.createUser(`winner${counter}@example.com`, `winner${counter}@wallet.example`, `opt-${counter}`);
    const userId = user.id || user;
    const ticket = db.createTicket(userId, `https://example.com/review/${counter}`, 'review', 'Merchant', 940000 + counter, true, true, null);
    db.setSetting('raffle_fund_sats', '100');
    return db.createRaffle(940000 + counter, `hash-${counter}`, 1, 0, ticket.id, 100, 100, `token-${counter}`, '2030-01-01T00:00:00.000Z');
}

function status(raffleId) {
    return db.getAllRaffles().find(r => r.id === raffleId);
}

async function main() {
    await db.initializeDatabase();
    const originalPay = lightning.payLightningAddress;
    const app = express();
    app.use(express.json());
    app.use('/admin', adminRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const port = server.address().port;

    try {
        let payCalls = 0;

        /* A: a successful admin payout closes the claim so the winner's link cannot pay again. */
        const a = newRaffle();
        lightning.payLightningAddress = async () => { payCalls += 1; return { paymentHash: 'hash-a' }; };
        let response = await post(port, `/admin/raffle/${a.id}/pay`);
        assert.strictEqual(response.statusCode, 200, JSON.stringify(response.body));
        assert.strictEqual(status(a.id).claim_status, 'claimed');
        assert.strictEqual(status(a.id).payment_status, 'paid');
        assert.deepStrictEqual(db.reserveRaffleClaim(a.id), { reserved: false, status: 'claimed' });

        /* B: a definite not-sent failure reopens the claim. */
        const b = newRaffle();
        lightning.payLightningAddress = async () => { payCalls += 1; const e = new Error('no route'); e.paymentOutcome = 'not_sent'; throw e; };
        response = await post(port, `/admin/raffle/${b.id}/pay`);
        assert.strictEqual(response.statusCode, 500);
        assert.strictEqual(status(b.id).claim_status, 'pending');

        /* C: an unknown outcome leaves the claim processing and blocks a retry. */
        const c = newRaffle();
        const callsBeforeC = payCalls;
        lightning.payLightningAddress = async () => { payCalls += 1; throw new Error('socket hang up'); };
        response = await post(port, `/admin/raffle/${c.id}/pay`);
        assert.strictEqual(response.statusCode, 500);
        assert.strictEqual(status(c.id).claim_status, 'processing');
        response = await post(port, `/admin/raffle/${c.id}/pay`);
        assert.strictEqual(response.statusCode, 409, 'a retry after an unknown outcome must be refused');
        assert.strictEqual(payCalls, callsBeforeC + 1, 'the retry must not reach LND');

        /* D: a claim already reserved by the winner's LNURL link blocks the admin payout. */
        const d = newRaffle();
        assert.strictEqual(db.reserveRaffleClaim(d.id).reserved, true);
        const callsBeforeD = payCalls;
        response = await post(port, `/admin/raffle/${d.id}/pay`);
        assert.strictEqual(response.statusCode, 409);
        assert.strictEqual(payCalls, callsBeforeD, 'admin payout must not run while the claim is processing');

        /* E: marking a prize paid by hand closes the winner's LNURL link. */
        const e = newRaffle();
        response = await post(port, `/admin/raffle/${e.id}/mark-paid`);
        assert.strictEqual(response.statusCode, 200, JSON.stringify(response.body));
        assert.strictEqual(status(e.id).claim_status, 'claimed'); // paid by hand: closed as claimed, not expired
        assert.strictEqual(db.reserveRaffleClaim(e.id).reserved, false);

        console.log('✅ Admin payouts and LNURL claims cannot both pay the same prize');
    } finally {
        lightning.payLightningAddress = originalPay;
        server.close();
    }
}

main().catch(error => {
    console.error(`❌ ${error.stack || error.message}`);
    process.exit(1);
});
