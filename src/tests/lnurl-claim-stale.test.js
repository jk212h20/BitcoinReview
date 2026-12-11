const assert = require('assert');
const { spawnSync } = require('child_process');
const os = require('os');
const path = require('path');

const databasePath = process.env.DATABASE_PATH || path.join(os.tmpdir(), `bitcoin-review-lnurl-claim-stale-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;

const db = require('../services/database');

const isChild = process.env.LNURL_CLAIM_STALE_TEST_CHILD === '1';

async function childMain() {
    await db.initializeDatabase();
    const result = db.reserveRaffleClaim(parseInt(process.env.LNURL_CLAIM_STALE_TEST_RAFFLE_ID, 10));
    process.stdout.write(`CLAIM_RESULT:${JSON.stringify(result)}\n`);
}

async function main() {
    await db.initializeDatabase();
    db.setSetting('raffle_fund_sats', '100');
    const raffle = db.createRaffle(939460, 'stale-snapshot-hash', 1, 0, null, 100, 100, 'stale-token', '2030-01-01T00:00:00.000Z');

    /* Another process reserves the claim while this process keeps an older
       in-memory snapshot. */
    const child = spawnSync(process.execPath, [__filename], {
        env: { ...process.env, LNURL_CLAIM_STALE_TEST_CHILD: '1', LNURL_CLAIM_STALE_TEST_RAFFLE_ID: String(raffle.id) },
        encoding: 'utf8'
    });
    assert.strictEqual(child.status, 0, `child failed: ${child.stderr}`);
    assert.ok(child.stdout.includes('"reserved":true'), 'the other process must reserve the claim');

    /* An unrelated write from the stale process must not erase the
       reservation. */
    db.setSetting('unrelated_setting', 'x');
    assert.deepStrictEqual(
        db.reserveRaffleClaim(raffle.id),
        { reserved: false, status: 'processing' },
        'a stale process must not reserve a claim that is already processing'
    );

    /* Expiry must never rewrite a processing claim. */
    assert.strictEqual(db.markRaffleClaimExpired(raffle.id).changed, false, 'expiry must not touch a processing claim');
    assert.strictEqual(db.findRaffleByClaimToken('stale-token').claim_status, 'processing');

    /* A payment hash is mandatory to finish a claim. */
    assert.throws(() => db.markRaffleClaimed(raffle.id, ''), error => error.code === 'PAYMENT_HASH_REQUIRED');
    assert.strictEqual(db.findRaffleByClaimToken('stale-token').claim_status, 'processing');

    /* A processing raffle cannot be deleted or refunded. */
    assert.throws(() => db.deleteRaffle(raffle.id, 100), error => error.code === 'PAID_RAFFLE');
    assert.ok(db.findRaffleByClaimToken('stale-token'), 'processing raffle must still exist');

    assert.strictEqual(db.markRaffleClaimed(raffle.id, 'abc123').changed, true);
    console.log('✅ Stale snapshots, expiry, empty hashes and deletion cannot corrupt an in-flight claim');
}

(isChild ? childMain() : main()).catch(error => {
    console.error(`❌ ${error.stack || error.message}`);
    process.exit(1);
});
