// On-chain deposit accounting: which LND transactions count, and how the
// static-address watcher (NWC mode) pages through history from a baseline.
// Run with: node src/tests/onchain-deposits.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-onchain-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
process.env.LND_REST_URL = 'https://lnd.test';
process.env.LND_MACAROON = 'test-macaroon';

const db = require('../services/database');
const lightning = require('../services/lightning');

let failures = 0;
function check(name, ok, detail) {
    if (ok) console.log('ok   ' + name);
    else { failures++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

const ADDR = 'bc1qdepositaddressforthetest000000000000';
const OTHER = 'bc1qsomeoneelseswalletaddress0000000000';

// --- LND: which transactions count
const base = { amount: '50000', num_confirmations: 3, dest_addresses: [ADDR] };
check('confirmed single-destination payment counts in full', lightning.incomingSatsToAddress(base, ADDR) === 50000);
check('unconfirmed payment does not count', lightning.incomingSatsToAddress({ ...base, num_confirmations: 0 }, ADDR) === 0);
check('missing confirmation count does not count', lightning.incomingSatsToAddress({ amount: '50000', dest_addresses: [ADDR] }, ADDR) === 0);
check('outgoing transaction does not count', lightning.incomingSatsToAddress({ ...base, amount: '-50000' }, ADDR) === 0);
check('zero net does not count', lightning.incomingSatsToAddress({ ...base, amount: '0' }, ADDR) === 0);
check('other address does not count', lightning.incomingSatsToAddress(base, OTHER) === 0);
check('only the outputs to this address are summed (output_details)', lightning.incomingSatsToAddress({
    amount: '80000', num_confirmations: 2, dest_addresses: [ADDR, OTHER],
    output_details: [{ address: ADDR, amount: '30000' }, { address: OTHER, amount: '50000' }]
}, ADDR) === 30000);
check('two outputs to the same address add up', lightning.incomingSatsToAddress({
    amount: '80000', num_confirmations: 2, dest_addresses: [ADDR],
    output_details: [{ address: ADDR, amount: '30000' }, { address: ADDR, amount: '20000' }]
}, ADDR) === 50000);
check('credit never exceeds the wallet net change', lightning.incomingSatsToAddress({
    amount: '10000', num_confirmations: 2, dest_addresses: [ADDR],
    output_details: [{ address: ADDR, amount: '30000' }]
}, ADDR) === 10000);
check('multi-destination without output details is left for the operator', lightning.incomingSatsToAddress({
    amount: '80000', num_confirmations: 2, dest_addresses: [ADDR, OTHER]
}, ADDR) === 0);
check('a stricter confirmation policy is honoured', lightning.incomingSatsToAddress({ ...base, num_confirmations: 2 }, ADDR, 3) === 0);

// --- mempool.space stand-in
function tx(txid, height, opts = {}) {
    return {
        txid,
        status: height === null ? { confirmed: false } : { confirmed: true, block_height: height },
        vin: opts.spendsFrom ? [{ prevout: { scriptpubkey_address: ADDR } }] : [{ prevout: { scriptpubkey_address: OTHER } }],
        vout: [{ scriptpubkey_address: ADDR, value: opts.value || 1000 }, { scriptpubkey_address: OTHER, value: 5 }]
    };
}
function mempool(pages, tip) {
    const calls = [];
    global.fetch = async url => {
        calls.push(String(url).replace('https://mempool.space/api', ''));
        const u = String(url).replace('https://mempool.space/api', '');
        let body;
        if (u === '/blocks/tip/height') body = tip;
        else if (u === `/address/${ADDR}/txs`) body = pages[0];
        else {
            const m = /\/txs\/chain\/(.+)$/.exec(u);
            const index = pages.findIndex(p => p.length && p[p.length - 1].txid === m[1]);
            body = pages[index + 1] || [];
        }
        return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    };
    return calls;
}

async function main() {
    await db.initializeDatabase();
    const originalFetch = global.fetch;
    try {
        // pagination: three full pages then a short one, all above the baseline
        const mk = (from, n) => Array.from({ length: n }, (_, i) => tx(`tx${from - i}`, 2000 + (from - i)));
        let pages = [mk(100, 25), mk(75, 25), mk(50, 25), mk(25, 7)];
        let calls = mempool(pages, 1999);
        let found = await lightning.listConfirmedTxs(ADDR, 0);
        check('pagination reaches every confirmed transaction', found.length === 82, 'got ' + found.length);
        check('pages are requested by last seen txid', calls.includes(`/address/${ADDR}/txs/chain/tx76`));

        // baseline stops the walk and drops older history
        pages = [[...mk(100, 25).map((t, i) => tx(t.txid, 2000 - i))], mk(75, 25)];
        calls = mempool(pages, 1999);
        found = await lightning.listConfirmedTxs(ADDR, 1990);
        check('transactions below the baseline are dropped', found.every(t => t.status.block_height >= 1990) && found.length === 11, 'got ' + found.length);
        check('the walk stops at the baseline instead of fetching all history', calls.length === 1);

        // unconfirmed are ignored
        mempool([[tx('mem1', null), tx('conf1', 2001)]], 1999);
        found = await lightning.listConfirmedTxs(ADDR, 0);
        check('unconfirmed transactions are ignored', found.length === 1 && found[0].txid === 'conf1');

        // --- end to end through the database
        // history before activation, then new donations after
        const history = [tx('new2', 1005, { value: 700 }), tx('new1', 1001, { value: 1000 }), tx('mine', 1002, { spendsFrom: true, value: 9999 }), tx('old1', 990, { value: 123456 })];
        mempool([[tx('pending', null, { value: 4444 }), ...history]], 1000);
        await lightning.checkStaticOnchainDeposits(ADDR);
        check('baseline is stored at the chain tip on first watch', db.getSetting(`onchain_baseline_height:${ADDR}`) === '1000');
        const fund = () => parseInt(db.getSetting('raffle_fund_sats') || '0', 10);
        check('donations before activation are not imported; later ones are', fund() === 1700, 'fund ' + fund());

        await lightning.checkStaticOnchainDeposits(ADDR);
        check('a second pass credits nothing more', fund() === 1700);

        // a crash between creating the row and crediting it is repaired
        db.createDepositAddress(ADDR, 'onchain_tx', null, 'crashed1', 'on-chain donation');
        mempool([[tx('crashed1', 1010, { value: 300 }), ...history]], 1010);
        await lightning.checkStaticOnchainDeposits(ADDR);
        check('an uncredited row left by a crash is credited once', fund() === 2000, 'fund ' + fund());
        await lightning.checkStaticOnchainDeposits(ADDR);
        check('and not again', fund() === 2000);

        // a different address with no stored baseline and an explicit override
        process.env.NWC_ONCHAIN_BASELINE_HEIGHT = '5';
        const ADDR2 = 'bc1qanotherstaticaddressfortesting00000';
        const calls2 = mempool([[]], 9999);
        await lightning.checkStaticOnchainDeposits(ADDR2);
        check('NWC_ONCHAIN_BASELINE_HEIGHT overrides the chain tip', db.getSetting(`onchain_baseline_height:${ADDR2}`) === '5' && !calls2.includes('/blocks/tip/height'));
        delete process.env.NWC_ONCHAIN_BASELINE_HEIGHT;
    } finally {
        global.fetch = originalFetch;
    }
    try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('onchain deposit tests passed');
    process.exit(0);
}

main().catch(error => { console.error(error); process.exit(1); });
