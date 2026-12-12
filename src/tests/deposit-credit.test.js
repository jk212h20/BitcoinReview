// Deposit crediting is exactly-once and atomic.
// Run with: node src/tests/deposit-credit.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-credit-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
const db = require('../services/database');

let failures = 0;
function check(name, fn) {
    try { fn(); console.log('ok   ' + name); }
    catch (e) { failures++; console.log('FAIL ' + name + ' :: ' + e.message); }
}
const fund = () => parseInt(db.getSetting('raffle_fund_sats') || '0', 10);

async function main() {
    await db.initializeDatabase();
    db.setSetting('raffle_fund_sats', '1000');

    // A deposit that two overlapping pollers both saw as unpaid
    const { id } = db.createDepositAddress('addr-1', 'lightning', 'lnbc1', 'hash-1', 'test');
    const first = db.creditDeposit(id, 500);
    const second = db.creditDeposit(id, 500);
    check('first call credits', () => { assert.strictEqual(first.credited, true); assert.strictEqual(first.fundSats, 1500); });
    check('second call credits nothing', () => assert.strictEqual(second.credited, false));
    check('fund moved once', () => assert.strictEqual(fund(), 1500));
    check('row is marked received with the amount', () => {
        const row = db.getDepositAddressByPaymentHash('hash-1');
        assert.ok(row.received_at);
        assert.strictEqual(row.amount_received_sats, 500);
        assert.strictEqual(row.is_active, 0);
    });

    // Stale in-memory row (as held across an await) cannot double credit either
    const stale = db.getDepositAddressByPaymentHash('hash-1');
    check('stale row still blocked', () => assert.strictEqual(db.creditDeposit(stale.id, 500).credited, false));
    check('fund unchanged after stale retry', () => assert.strictEqual(fund(), 1500));

    // Many concurrent attempts
    const { id: id2 } = db.createDepositAddress('addr-2', 'lightning', 'lnbc2', 'hash-2', 'test');
    const results = await Promise.all(Array.from({ length: 10 }, () => Promise.resolve().then(() => db.creditDeposit(id2, 250))));
    check('10 concurrent attempts credit exactly once', () => {
        assert.strictEqual(results.filter(r => r.credited).length, 1);
        assert.strictEqual(fund(), 1750);
    });

    // Zero-amount invoice: marked received, fund untouched
    const { id: id3 } = db.createDepositAddress('addr-3', 'lightning', 'lnbc3', 'hash-3', 'test');
    const zero = db.creditDeposit(id3, 0);
    check('zero amount: received, no fund change', () => { assert.strictEqual(zero.credited, true); assert.strictEqual(fund(), 1750); });

    // Unknown id and bad amounts
    check('unknown id credits nothing', () => { assert.strictEqual(db.creditDeposit(99999, 100).credited, false); assert.strictEqual(fund(), 1750); });
    const { id: id4 } = db.createDepositAddress('addr-4', 'lightning', 'lnbc4', 'hash-4', 'test');
    check('negative amount never reduces the fund', () => { db.creditDeposit(id4, -50); assert.strictEqual(fund(), 1750); });

    // The wallet module must no longer update the fund by hand
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'lightning.js'), 'utf8');
    check('lightning.js uses creditDeposit, not markDepositReceived', () => {
        assert.ok(!/markDepositReceived\(/.test(src));
        assert.ok(src.includes('db.creditDeposit('));
    });
    check('lightning.js no longer writes raffle_fund_sats itself', () => assert.ok(!/setSetting\('raffle_fund_sats'/.test(src)));

    try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('all deposit-credit tests passed');
    process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
