// Unit tests for the NWC (Nostr Wallet Connect) Lightning backend.
// A fake wallet client stands in for the network; the protocol itself is
// covered by nwc-wire.test.js.
//
// Run with: node src/tests/nwc-lightning.test.js

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bolt11 = require('bolt11');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-raffle-nwc-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.LIGHTNING_BACKEND = 'nwc';
process.env.DONATION_ADDRESS = 'bc1ptestaddressforthenwcunittestonly0000000000000000000000000000';
delete process.env.LND_REST_URL;
delete process.env.LND_MACAROON;

const db = require('../services/database');
const lightning = require('../services/lightning');
const nwc = require('../services/lightning-nwc');
const sdk = require('@getalby/sdk/nwc');

function sha256(hex) {
    return crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
}

function makeInvoice(sats, opts = {}) {
    const preimage = opts.preimage || crypto.randomBytes(32).toString('hex');
    const hash = sha256(preimage);
    const base = {
        timestamp: Math.floor(Date.now() / 1000),
        tags: [
            { tagName: 'payment_hash', data: hash },
            { tagName: 'payment_secret', data: crypto.randomBytes(32).toString('hex') },
            { tagName: 'description', data: 'test' }
        ]
    };
    if (opts.msat) base.millisatoshis = String(opts.msat);
    else if (sats) base.satoshis = sats;
    const encoded = bolt11.encode(base);
    const signed = bolt11.sign(encoded, crypto.randomBytes(32).toString('hex'));
    return { invoice: signed.paymentRequest, preimage, hash };
}

/** A fake NWC client. Each method can be replaced per test. */
function fakeClient(overrides = {}) {
    const calls = [];
    const client = {
        calls,
        async getInfo() { calls.push(['getInfo']); return { alias: 'fake', pubkey: 'pk', block_height: 1, methods: ['pay_invoice', 'make_invoice', 'lookup_invoice', 'get_info'] }; },
        async payInvoice(req) { calls.push(['payInvoice', req]); throw new Error('payInvoice not set'); },
        async makeInvoice(req) { calls.push(['makeInvoice', req]); throw new Error('makeInvoice not set'); },
        async lookupInvoice(req) { calls.push(['lookupInvoice', req]); throw new sdk.Nip47WalletError('not found', 'NOT_FOUND'); },
        close() {}
    };
    return Object.assign(client, overrides);
}

function tx(extra) {
    return Object.assign({ type: 'incoming', state: 'pending', invoice: '', payment_hash: '', amount: 0, fees_paid: 0, settled_at: 0, created_at: 0, expires_at: 0, preimage: '' }, extra);
}

let step = 0;
function ok(name) { step++; console.log(`  ok ${step}. ${name}`); }

async function main() {
    await db.initializeDatabase();

    // ── backend selection ──────────────────────────────────────────────
    nwc.setClientForTests(null);
    delete process.env.NWC_URL;
    process.env.LIGHTNING_BACKEND = 'lnd';
    assert.strictEqual(lightning.backend(), 'lnd'); ok('LIGHTNING_BACKEND=lnd is respected');
    process.env.LIGHTNING_BACKEND = 'nwc';
    assert.strictEqual(lightning.backend(), 'nwc'); ok('LIGHTNING_BACKEND=nwc is respected');
    delete process.env.LIGHTNING_BACKEND;
    assert.strictEqual(lightning.backend(), 'lnd'); ok('no NWC_URL and no LND vars defaults to lnd');
    process.env.NWC_URL = 'nostr+walletconnect://x';
    assert.strictEqual(lightning.backend(), 'nwc'); ok('NWC_URL without LND vars selects nwc');
    process.env.LND_REST_URL = 'https://lnd.test';
    process.env.LND_MACAROON = 'mac';
    assert.strictEqual(lightning.backend(), 'lnd'); ok('LND vars present keep lnd unless LIGHTNING_BACKEND says nwc');
    delete process.env.LND_REST_URL; delete process.env.LND_MACAROON; delete process.env.NWC_URL;
    process.env.LIGHTNING_BACKEND = 'nwc';

    // ── decoding ───────────────────────────────────────────────────────
    const hundred = makeInvoice(100);
    const decoded = nwc.decodePayReq(hundred.invoice);
    assert.strictEqual(decoded.num_msat, '100000');
    assert.strictEqual(decoded.num_satoshis, '100');
    assert.strictEqual(decoded.payment_hash, hundred.hash);
    ok('decodePayReq returns sats, exact msat and payment hash');
    const odd = nwc.decodePayReq(makeInvoice(0, { msat: 100900 }).invoice);
    assert.strictEqual(odd.num_msat, '100900');
    assert.strictEqual(odd.num_satoshis, '100');
    ok('a 100.9 sat invoice keeps its millisatoshis (claim route can reject it)');
    assert.throws(() => nwc.decodePayReq('not an invoice'), e => e.paymentOutcome === 'not_sent');
    ok('garbage invoices are a definite not_sent');

    // ── paying ─────────────────────────────────────────────────────────
    // fund the site ledger with 1000 sats of donations
    const seed = db.createDepositAddress('bc1qseed', 'onchain');
    db.markDepositReceived(seed.id, 1000);

    let client = fakeClient();
    nwc.setClientForTests(client);

    const good = makeInvoice(100);
    client.payInvoice = async req => { client.calls.push(['payInvoice', req]); return { preimage: good.preimage, fees_paid: 1000 }; };
    const paid = await lightning.payInvoice(good.invoice);
    assert.strictEqual(paid.payment_hash, good.hash);
    assert.strictEqual(paid.payment_preimage, good.preimage);
    assert.deepStrictEqual(client.calls.find(c => c[0] === 'payInvoice')[1], { invoice: good.invoice });
    ok('payInvoice succeeds and returns the payment hash and preimage');

    client = fakeClient();
    nwc.setClientForTests(client);
    const tooBig = makeInvoice(5000);
    await assert.rejects(lightning.payInvoice(tooBig.invoice), e => e.code === 'BUDGET_EXCEEDED' && e.paymentOutcome === 'not_sent');
    assert.strictEqual(client.calls.filter(c => c[0] === 'payInvoice').length, 0);
    ok('the ledger budget stops an oversized payment before the wallet is asked');

    for (const code of ['QUOTA_EXCEEDED', 'INSUFFICIENT_BALANCE', 'RESTRICTED', 'UNAUTHORIZED', 'RATE_LIMITED']) {
        client = fakeClient({ async payInvoice() { throw new sdk.Nip47WalletError('refused', code); } });
        nwc.setClientForTests(client);
        await assert.rejects(lightning.payInvoice(makeInvoice(10).invoice),
            e => e.paymentOutcome === 'not_sent' && e.code === 'NWC_PAYMENT_REFUSED', code);
    }
    ok('wallet refusals (quota, balance, restricted, unauthorized, rate limit) are not_sent');

    client = fakeClient({ async payInvoice() { throw new sdk.Nip47PublishError('failed to publish', 'INTERNAL', []); } });
    nwc.setClientForTests(client);
    await assert.rejects(lightning.payInvoice(makeInvoice(10).invoice), e => e.paymentOutcome === 'not_sent');
    client = fakeClient({ async payInvoice() { throw new sdk.Nip47NetworkError('Failed to connect', 'OTHER'); } });
    nwc.setClientForTests(client);
    await assert.rejects(lightning.payInvoice(makeInvoice(10).invoice), e => e.paymentOutcome === 'not_sent');
    ok('a request no relay accepted is not_sent');

    // reply timeout, wallet later reports the payment as settled
    const lateInv = makeInvoice(50);
    client = fakeClient({
        async payInvoice() { throw new sdk.Nip47ReplyTimeoutError('reply timeout', 'INTERNAL'); },
        async lookupInvoice() { return tx({ type: 'outgoing', state: 'settled', preimage: lateInv.preimage, payment_hash: lateInv.hash }); }
    });
    nwc.setClientForTests(client);
    const reconciled = await lightning.payInvoice(lateInv.invoice);
    assert.strictEqual(reconciled.payment_preimage, lateInv.preimage);
    ok('a timeout is reconciled to success when the wallet shows the payment settled');

    // reply timeout, wallet says failed
    client = fakeClient({
        async payInvoice() { throw new sdk.Nip47ReplyTimeoutError('reply timeout', 'INTERNAL'); },
        async lookupInvoice() { return tx({ type: 'outgoing', state: 'failed' }); }
    });
    nwc.setClientForTests(client);
    await assert.rejects(lightning.payInvoice(makeInvoice(50).invoice), e => e.paymentOutcome === 'not_sent');
    ok('a timeout is not_sent only when the wallet reports the payment failed');

    // reply timeout, wallet says pending / not found / unreachable
    for (const lookup of [
        async () => tx({ type: 'outgoing', state: 'pending' }),
        async () => { throw new sdk.Nip47WalletError('nf', 'NOT_FOUND'); },
        async () => { throw new sdk.Nip47ReplyTimeoutError('t', 'INTERNAL'); }
    ]) {
        client = fakeClient({
            async payInvoice() { throw new sdk.Nip47ReplyTimeoutError('reply timeout', 'INTERNAL'); },
            lookupInvoice: lookup
        });
        nwc.setClientForTests(client);
        await assert.rejects(lightning.payInvoice(makeInvoice(50).invoice), e => e.paymentOutcome === 'unknown' && e.code === 'NWC_PAYMENT_UNKNOWN');
    }
    ok('timeouts with a pending, missing or unreachable record stay unknown');

    client = fakeClient({ async payInvoice() { throw new sdk.Nip47PublishTimeoutError('publish timeout', 'INTERNAL'); } });
    nwc.setClientForTests(client);
    await assert.rejects(lightning.payInvoice(makeInvoice(50).invoice), e => e.paymentOutcome === 'unknown');
    client = fakeClient({ async payInvoice() { throw new sdk.Nip47WalletError('route not found', 'PAYMENT_FAILED'); } });
    nwc.setClientForTests(client);
    await assert.rejects(lightning.payInvoice(makeInvoice(50).invoice), e => e.paymentOutcome === 'unknown');
    ok('publish timeouts and generic PAYMENT_FAILED stay unknown without proof');

    const wrongPre = makeInvoice(50);
    client = fakeClient({ async payInvoice() { return { preimage: crypto.randomBytes(32).toString('hex'), fees_paid: 0 }; } });
    nwc.setClientForTests(client);
    await assert.rejects(lightning.payInvoice(wrongPre.invoice), e => e.paymentOutcome === 'unknown' && e.code === 'NWC_PAYMENT_RESULT_INCOMPLETE');
    client = fakeClient({ async payInvoice() { return { fees_paid: 0 }; } });
    nwc.setClientForTests(client);
    await assert.rejects(lightning.payInvoice(wrongPre.invoice), e => e.paymentOutcome === 'unknown');
    ok('a reply without a matching preimage is not trusted');

    // zero-amount invoice needs an explicit amount
    const zero = makeInvoice(0);
    client = fakeClient({ async payInvoice(req) { client.calls.push(['payInvoice', req]); return { preimage: zero.preimage, fees_paid: 0 }; } });
    nwc.setClientForTests(client);
    await assert.rejects(nwc.payInvoice(zero.invoice), e => e.paymentOutcome === 'not_sent');
    const zeroPaid = await lightning.payInvoice(zero.invoice, 20);
    assert.strictEqual(zeroPaid.payment_hash, zero.hash);
    assert.strictEqual(client.calls.find(c => c[0] === 'payInvoice')[1].amount, 20000);
    ok('zero-amount invoices are paid only with an explicit amount (sent in msat)');

    // ── making invoices ────────────────────────────────────────────────
    const made = makeInvoice(500);
    client = fakeClient({ async makeInvoice(req) { client.calls.push(['makeInvoice', req]); return tx({ invoice: made.invoice, payment_hash: made.hash, amount: 500000 }); } });
    nwc.setClientForTests(client);
    const result = await lightning.createDonationInvoice(500, 'Donation test');
    assert.strictEqual(result.paymentHash, made.hash);
    assert.deepStrictEqual(client.calls[0][1], { amount: 500000, description: 'Donation test', expiry: 604800 });
    const row = db.getDepositAddressByPaymentHash(made.hash);
    assert.ok(row && row.type === 'lightning' && !row.received_at);
    ok('createDonationInvoice asks for the amount in msat and tracks the invoice');
    await assert.rejects(lightning.createDonationInvoice(0), e => e.code === 'NWC_AMOUNT_REQUIRED');
    ok('zero-amount donation invoices are refused in NWC mode');

    const wrongAmount = makeInvoice(400);
    client = fakeClient({ async makeInvoice() { return tx({ invoice: wrongAmount.invoice, payment_hash: wrongAmount.hash }); } });
    nwc.setClientForTests(client);
    await assert.rejects(lightning.createDonationInvoice(500), e => e.code === 'NWC_RESPONSE_MISMATCH');
    ok('an invoice with a different amount from the wallet is rejected');

    // ── Lightning deposits ─────────────────────────────────────────────
    const fundBefore = parseInt(db.getSetting('raffle_fund_sats') || '0');
    client = fakeClient({ async lookupInvoice() { return tx({ type: 'incoming', state: 'pending', expires_at: Math.floor(Date.now() / 1000) + 3600 }); } });
    nwc.setClientForTests(client);
    await lightning.checkForDeposits();
    assert.strictEqual(parseInt(db.getSetting('raffle_fund_sats') || '0'), fundBefore);
    ok('an unpaid invoice does not change the fund');

    client = fakeClient({ async lookupInvoice() { return tx({ type: 'incoming', state: 'settled', amount: 500000, payment_hash: made.hash }); } });
    nwc.setClientForTests(client);
    await lightning.checkForDeposits();
    await lightning.checkForDeposits();
    assert.strictEqual(parseInt(db.getSetting('raffle_fund_sats') || '0'), fundBefore + 500);
    assert.ok(db.getDepositAddressByPaymentHash(made.hash).received_at);
    ok('a settled invoice is credited exactly once');

    // old LND-era invoices are not looked up on the NWC wallet
    const oldInv = makeInvoice(100);
    db.createDepositAddress(oldInv.invoice, 'lightning', oldInv.invoice, oldInv.hash, 'old node');
    const seen = [];
    client = fakeClient({ async lookupInvoice(req) { seen.push(req.payment_hash); throw new sdk.Nip47WalletError('nf', 'NOT_FOUND'); } });
    nwc.setClientForTests(client);
    await lightning.checkForDeposits();
    assert.ok(seen.includes(oldInv.hash), 'a fresh invoice is looked up');
    seen.length = 0;
    const realNow = Date.now;
    Date.now = () => realNow() + 40 * 24 * 60 * 60 * 1000;
    try { await lightning.checkForDeposits(); } finally { Date.now = realNow; }
    assert.ok(!seen.includes(oldInv.hash), 'an invoice older than 31 days is skipped');
    ok('invoices older than 31 days are not looked up');

    // ── deposit info and the static on-chain address ───────────────────
    db.deactivateAllDepositAddresses('onchain');
    db.createDepositAddress('bc1qoldlndaddress', 'onchain');
    db.deactivateAllDepositAddresses('lightning');
    db.createDepositAddress('lnbcold', 'lightning', 'lnbcold', 'aa'.repeat(32), 'old');
    const info = await lightning.getDepositInfo();
    assert.strictEqual(info.onchainAddress, process.env.DONATION_ADDRESS);
    assert.strictEqual(info.lightningInvoice, null);
    assert.strictEqual(db.getActiveDepositAddress('onchain').address, process.env.DONATION_ADDRESS);
    assert.strictEqual(lightning.getDepositInfoCached().lightningInvoice, null);
    ok('old LND address and invoice are retired; the static address is shown');

    // on-chain deposits through mempool.space
    const addr = process.env.DONATION_ADDRESS;
    const originalFetch = global.fetch;
    const mempoolTxs = [
        { txid: '1'.repeat(64), status: { confirmed: true, block_height: 101 }, vin: [{ prevout: { scriptpubkey_address: 'bc1qsomeoneelse' } }], vout: [{ scriptpubkey_address: addr, value: 4000 }, { scriptpubkey_address: 'bc1qchange', value: 99 }] },
        { txid: '2'.repeat(64), status: { confirmed: false }, vin: [], vout: [{ scriptpubkey_address: addr, value: 7000 }] },
        { txid: '3'.repeat(64), status: { confirmed: true, block_height: 101 }, vin: [{ prevout: { scriptpubkey_address: addr } }], vout: [{ scriptpubkey_address: addr, value: 9000 }] }
    ];
    global.fetch = async url => {
        // The watcher counts donations from the chain tip at first sight (here block 100).
        if (String(url).endsWith('/blocks/tip/height')) return { ok: true, status: 200, json: async () => 100 };
        assert.ok(String(url).includes(`/address/${addr}/txs`), String(url));
        return { ok: true, status: 200, json: async () => mempoolTxs };
    };
    try {
        const before = parseInt(db.getSetting('raffle_fund_sats') || '0');
        await lightning.checkForDeposits();
        await lightning.checkForDeposits();
        assert.strictEqual(parseInt(db.getSetting('raffle_fund_sats') || '0'), before + 4000);
        ok('a confirmed on-chain donation is credited once; unconfirmed and self-spend change are ignored');
        mempoolTxs[1].status = { confirmed: true, block_height: 102 };
        await lightning.checkForDeposits();
        assert.strictEqual(parseInt(db.getSetting('raffle_fund_sats') || '0'), before + 11000);
        ok('the unconfirmed transaction is credited once it confirms');
        assert.strictEqual(db.getTotalDonationsReceived() >= 1000 + 500 + 11000, true);
    } finally {
        global.fetch = originalFetch;
    }

    // ── status ─────────────────────────────────────────────────────────
    client = fakeClient();
    nwc.setClientForTests(client);
    const status = await lightning.isConfigured();
    assert.strictEqual(status.configured, true);
    ok('isConfigured reports a working NWC connection');
    client = fakeClient({ async getInfo() { return { alias: 'x', pubkey: 'p', block_height: 1, methods: ['get_info', 'make_invoice'] }; } });
    nwc.setClientForTests(client);
    const missing = await lightning.isConfigured();
    assert.strictEqual(missing.configured, false);
    assert.ok(/pay_invoice/.test(missing.reason) && /lookup_invoice/.test(missing.reason));
    ok('isConfigured names the permissions a connection is missing');

    console.log(`\n✅ NWC Lightning backend: ${step} checks passed`);
}

main()
    .then(() => { try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ } process.exit(0); })
    .catch(error => {
        console.error(`❌ ${error.stack || error.message}`);
        try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
        process.exit(1);
    });
