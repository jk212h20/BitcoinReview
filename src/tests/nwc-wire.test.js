// End-to-end NWC test over a real (local) Nostr relay.
//
// Runs the real NWCClient (used by lightning-nwc.js) against a mock wallet
// built with the SDK's own NWCWalletService, talking through a tiny in-process
// relay on 127.0.0.1. It proves the wire protocol, encryption, error codes and
// our mapping to paymentOutcome work together, without any real wallet.
//
// Run with: node src/tests/nwc-wire.test.js

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');
const bolt11 = require('bolt11');
const { generateSecretKey, getPublicKey } = require('nostr-tools/pure');
const { NWCWalletService, NWCWalletServiceKeyPair } = require('@getalby/sdk/nwc');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-raffle-nwcwire-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.LIGHTNING_BACKEND = 'nwc';
delete process.env.LND_REST_URL;
delete process.env.LND_MACAROON;

const db = require('../services/database');
const lightning = require('../services/lightning');
const nwc = require('../services/lightning-nwc');

const toHex = bytes => Buffer.from(bytes).toString('hex');
const sha256 = hex => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');

// ── a minimal NIP-01 relay ────────────────────────────────────────────
function startRelay() {
    const events = [];
    const subs = new Map(); // ws -> Map(subId -> filters)
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });

    function matches(event, filter) {
        if (filter.ids && !filter.ids.includes(event.id)) return false;
        if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
        if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
        if (filter.since && event.created_at < filter.since) return false;
        if (filter.until && event.created_at > filter.until) return false;
        for (const key of Object.keys(filter)) {
            if (key[0] !== '#') continue;
            const wanted = filter[key];
            const values = event.tags.filter(t => t[0] === key.slice(1)).map(t => t[1]);
            if (!values.some(v => wanted.includes(v))) return false;
        }
        return true;
    }

    wss.on('connection', ws => {
        subs.set(ws, new Map());
        ws.on('message', raw => {
            let msg;
            try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
            if (msg[0] === 'EVENT') {
                const event = msg[1];
                events.push(event);
                ws.send(JSON.stringify(['OK', event.id, true, '']));
                for (const [client, clientSubs] of subs) {
                    for (const [subId, filters] of clientSubs) {
                        if (filters.some(f => matches(event, f)) && client.readyState === 1) {
                            client.send(JSON.stringify(['EVENT', subId, event]));
                        }
                    }
                }
            } else if (msg[0] === 'REQ') {
                const subId = msg[1];
                const filters = msg.slice(2);
                subs.get(ws).set(subId, filters);
                for (const event of events) {
                    if (filters.some(f => matches(event, f))) ws.send(JSON.stringify(['EVENT', subId, event]));
                }
                ws.send(JSON.stringify(['EOSE', subId]));
            } else if (msg[0] === 'CLOSE') {
                subs.get(ws).delete(msg[1]);
            }
        });
        ws.on('close', () => subs.delete(ws));
    });

    return new Promise(resolve => wss.on('listening', () => resolve({ wss, url: `ws://127.0.0.1:${wss.address().port}` })));
}

function makeInvoice(sats) {
    const preimage = crypto.randomBytes(32).toString('hex');
    const hash = sha256(preimage);
    const encoded = bolt11.encode({
        satoshis: sats,
        timestamp: Math.floor(Date.now() / 1000),
        tags: [
            { tagName: 'payment_hash', data: hash },
            { tagName: 'payment_secret', data: crypto.randomBytes(32).toString('hex') },
            { tagName: 'description', data: 'wire test' }
        ]
    });
    return { invoice: bolt11.sign(encoded, crypto.randomBytes(32).toString('hex')).paymentRequest, preimage, hash };
}

let step = 0;
function ok(name) { step++; console.log(`  ok ${step}. ${name}`); }

async function main() {
    await db.initializeDatabase();
    const seed = db.createDepositAddress('bc1qseed', 'onchain');
    db.markDepositReceived(seed.id, 100000);

    const relay = await startRelay();

    // wallet side
    const walletSecret = toHex(generateSecretKey());
    const walletPubkey = getPublicKey(Buffer.from(walletSecret, 'hex'));
    const clientSecret = toHex(generateSecretKey());
    const clientPubkey = getPublicKey(Buffer.from(clientSecret, 'hex'));

    const methods = ['get_info', 'make_invoice', 'pay_invoice', 'lookup_invoice'];
    const wallet = new NWCWalletService({ relayUrls: [relay.url] });
    await wallet.publishWalletServiceInfoEvent(walletSecret, methods, []);

    const invoices = new Map();   // hash -> { preimage, sats, state, type }
    const payable = new Map();    // hash -> preimage, invoices this wallet can pay
    const QUOTA_SATS = 1000;

    const unsubscribe = await wallet.subscribe(new NWCWalletServiceKeyPair(walletSecret, clientPubkey), {
        async getInfo() {
            return { result: { alias: 'mock', color: '#000000', pubkey: walletPubkey, network: 'mainnet', block_height: 1, block_hash: '00'.repeat(32), methods }, error: undefined };
        },
        async makeInvoice(req) {
            const sats = req.amount / 1000;
            const made = makeInvoice(sats);
            invoices.set(made.hash, { preimage: made.preimage, sats, state: 'pending', type: 'incoming' });
            return { result: { type: 'incoming', state: 'pending', invoice: made.invoice, description: req.description || '', description_hash: '', preimage: '', payment_hash: made.hash, amount: req.amount, fees_paid: 0, settled_at: 0, created_at: Math.floor(Date.now() / 1000), expires_at: Math.floor(Date.now() / 1000) + (req.expiry || 3600) }, error: undefined };
        },
        async payInvoice(req) {
            const hash = nwc.decodePayReq(req.invoice).payment_hash;
            const msat = Number(nwc.decodePayReq(req.invoice).num_msat);
            if (msat > QUOTA_SATS * 1000) return { result: undefined, error: { code: 'QUOTA_EXCEEDED', message: 'budget used up' } };
            const preimage = payable.get(hash);
            if (!preimage) return { result: undefined, error: { code: 'PAYMENT_FAILED', message: 'no route' } };
            invoices.set(hash, { preimage, sats: msat / 1000, state: 'settled', type: 'outgoing' });
            return { result: { preimage, fees_paid: 0 }, error: undefined };
        },
        async lookupInvoice(req) {
            const entry = invoices.get(req.payment_hash);
            if (!entry) return { result: undefined, error: { code: 'NOT_FOUND', message: 'not found' } };
            return { result: { type: entry.type, state: entry.state, invoice: 'lnbc', description: '', description_hash: '', preimage: entry.state === 'settled' ? entry.preimage : '', payment_hash: req.payment_hash, amount: entry.sats * 1000, fees_paid: 0, settled_at: entry.state === 'settled' ? Math.floor(Date.now() / 1000) : 0, created_at: 0, expires_at: Math.floor(Date.now() / 1000) + 3600 }, error: undefined };
        }
    });

    // our side: the exact URL format a wallet gives out
    process.env.NWC_URL = `nostr+walletconnect://${walletPubkey}?relay=${encodeURIComponent(relay.url)}&secret=${clientSecret}`;
    nwc.setClientForTests(null);
    nwc.closeClient();

    try {
        const status = await lightning.isConfigured();
        assert.strictEqual(status.configured, true, JSON.stringify(status));
        assert.strictEqual(status.alias, 'mock');
        ok('get_info over a real relay: connection configured and permissions complete');

        const made = await lightning.createDonationInvoice(300, 'wire test donation');
        assert.ok(made.bolt11.startsWith('lnbc'));
        const row = db.getDepositAddressByPaymentHash(made.paymentHash);
        assert.ok(row && !row.received_at);
        ok('make_invoice returns a valid invoice that is tracked');

        const fundBefore = parseInt(db.getSetting('raffle_fund_sats') || '0');
        await lightning.checkForDeposits();
        assert.strictEqual(parseInt(db.getSetting('raffle_fund_sats') || '0'), fundBefore);
        ok('lookup_invoice on an unpaid invoice leaves the fund alone');

        invoices.get(made.paymentHash).state = 'settled';
        await lightning.checkForDeposits();
        assert.strictEqual(parseInt(db.getSetting('raffle_fund_sats') || '0'), fundBefore + 300);
        await lightning.checkForDeposits();
        assert.strictEqual(parseInt(db.getSetting('raffle_fund_sats') || '0'), fundBefore + 300);
        ok('a paid invoice is credited once through lookup_invoice');

        const prize = makeInvoice(200);
        payable.set(prize.hash, prize.preimage);
        const paid = await lightning.payInvoice(prize.invoice);
        assert.strictEqual(paid.payment_hash, prize.hash);
        assert.strictEqual(paid.payment_preimage, prize.preimage);
        ok('pay_invoice over a real relay returns the verified preimage');

        const big = makeInvoice(5000);
        payable.set(big.hash, big.preimage);
        await assert.rejects(nwc.payInvoice(big.invoice), e => e.paymentOutcome === 'not_sent' && e.code === 'NWC_PAYMENT_REFUSED');
        ok('QUOTA_EXCEEDED from the wallet arrives as not_sent');

        const lost = makeInvoice(100);
        await assert.rejects(nwc.payInvoice(lost.invoice), e => e.paymentOutcome === 'unknown');
        ok('PAYMENT_FAILED with no record in the wallet stays unknown');

        console.log(`\n✅ NWC wire protocol: ${step} checks passed`);
    } finally {
        nwc.closeClient();
        try { unsubscribe(); } catch (e) { /* ignore */ }
        try { wallet.close(); } catch (e) { /* ignore */ }
        relay.wss.close();
    }
}

main()
    .then(() => { try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ } process.exit(0); })
    .catch(error => {
        console.error(`❌ ${error.stack || error.message}`);
        try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
        process.exit(1);
    });
