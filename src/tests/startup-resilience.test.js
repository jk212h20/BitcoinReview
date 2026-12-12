/**
 * Startup resilience tests
 * - upstream fetches (mempool.space, BTCMap) time out instead of hanging
 * - stale caches are served when the upstream is down
 * - simultaneous cache refreshes share one fetch
 * - forced BTCMap refresh via the public API needs admin auth
 * - getRaffleCount matches getAllRaffles().length
 */

const assert = require('assert');
const express = require('express');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Short timeouts so the whole file runs in about a second.
const TIMEOUT_MS = 150;
process.env.BITCOIN_FETCH_TIMEOUT_MS = String(TIMEOUT_MS);
process.env.BTCMAP_FETCH_TIMEOUT_MS = String(TIMEOUT_MS);
const databasePath = path.join(os.tmpdir(), `bitcoin-review-startup-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;

const bitcoin = require('../services/bitcoin');
const btcmap = require('../services/btcmap');
const db = require('../services/database');
const auth = require('../services/auth');
const apiRoutes = require('../routes/api');

const realFetch = global.fetch;
const realNow = Date.now;
const MAX_WAIT_MS = TIMEOUT_MS * 6; // generous slack for slow CI machines

/** fetch stub that never answers, but honours the abort signal like real fetch */
function hangingFetch(calls) {
    return (url, opts = {}) => {
        calls.push(String(url));
        return new Promise((resolve, reject) => {
            if (!opts.signal) return reject(new Error('fetch called without a timeout signal'));
            opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
        });
    };
}

/** fetch stub that answers after a short delay */
function slowOkFetch(calls, body, delayMs = 40) {
    return (url) => {
        calls.push(String(url));
        return new Promise(resolve => setTimeout(() => resolve({
            ok: true,
            text: async () => String(body),
            json: async () => body
        }), delayMs));
    };
}

async function timed(promise) {
    const start = realNow();
    let outcome;
    try {
        outcome = { value: await promise };
    } catch (error) {
        outcome = { error };
    }
    outcome.ms = realNow() - start;
    return outcome;
}

function request(port, requestPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.get({ hostname: '127.0.0.1', port, path: requestPath, headers }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => resolve({ statusCode: res.statusCode, body: JSON.parse(body) }));
        });
        req.on('error', reject);
    });
}

async function testBitcoinTimeouts() {
    const calls = [];
    global.fetch = hangingFetch(calls);

    for (const [label, fn] of [
        ['getCurrentBlockHeight', () => bitcoin.getCurrentBlockHeight()],
        ['getBlockHash', () => bitcoin.getBlockHash(900000)],
        ['getBlock(height)', () => bitcoin.getBlock(900000)],
        ['getRaffleInfo (cold cache)', () => bitcoin.getRaffleInfo()]
    ]) {
        const result = await timed(fn());
        assert(result.error, `${label} should reject when upstream hangs`);
        assert(result.ms < MAX_WAIT_MS, `${label} rejected too slowly (${result.ms}ms)`);
        console.log(`  ok ${label} rejects in ${result.ms}ms`);
    }
    assert(calls.length >= 4, 'hanging fetch should have been called');
}

async function testBitcoinDedupeAndStale() {
    // Concurrent callers share one upstream request
    const calls = [];
    global.fetch = slowOkFetch(calls, 900123);
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => bitcoin.getRaffleInfo()));
    assert.strictEqual(calls.length, 1, `expected 1 fetch for 5 concurrent calls, got ${calls.length}`);
    assert(results.every(r => r === results[0]), 'all callers should get the same result');
    assert.strictEqual(results[0].currentHeight, 900123);
    console.log('  ok 5 concurrent getRaffleInfo calls made 1 fetch');

    // Fresh cache: no further fetches
    await bitcoin.getRaffleInfo();
    assert.strictEqual(calls.length, 1, 'fresh cache should not refetch');

    // Expire the cache, upstream hangs: stale value returned within the timeout
    Date.now = () => realNow() + 60 * 60 * 1000;
    try {
        const hangCalls = [];
        global.fetch = hangingFetch(hangCalls);
        const stale = await timed(Promise.all([bitcoin.getRaffleInfo(), bitcoin.getRaffleInfo()]));
        assert(!stale.error, 'stale cache should be returned instead of an error');
        assert.strictEqual(stale.value[0].currentHeight, 900123);
        assert(stale.ms < MAX_WAIT_MS, `stale fallback too slow (${stale.ms}ms)`);
        assert.strictEqual(hangCalls.length, 1, 'concurrent stale refreshes should share one fetch');
        console.log(`  ok expired cache + hung upstream returns stale in ${stale.ms}ms`);
    } finally {
        Date.now = realNow;
    }

    // After a failure the in-flight slot is released (a later refresh can run)
    Date.now = () => realNow() + 2 * 60 * 60 * 1000;
    try {
        const retryCalls = [];
        global.fetch = slowOkFetch(retryCalls, 900200);
        const info = await bitcoin.getRaffleInfo();
        assert.strictEqual(info.currentHeight, 900200);
        assert.strictEqual(retryCalls.length, 1);
        console.log('  ok refresh works again after a failed one');
    } finally {
        Date.now = realNow;
    }
}

async function testBtcmapTimeoutsAndStale() {
    // Cold cache + hung upstream: helper resolves with [] after the timeout
    const calls = [];
    global.fetch = hangingFetch(calls);
    const cold = await timed(btcmap.fetchMerchants());
    assert(!cold.error && Array.isArray(cold.value) && cold.value.length === 0, 'cold failure should yield []');
    assert(cold.ms < MAX_WAIT_MS, `btcmap cold failure too slow (${cold.ms}ms)`);
    console.log(`  ok btcmap cold cache + hung upstream returns [] in ${cold.ms}ms`);

    // Concurrent forced refreshes share one fetch
    const okCalls = [];
    global.fetch = slowOkFetch(okCalls, [{ id: 'node:1' }, { id: 'node:2' }]);
    const shared = await Promise.all([1, 2, 3].map(() => btcmap.fetchMerchants({ forceRefresh: true })));
    assert.strictEqual(okCalls.length, 1, `expected 1 BTCMap fetch, got ${okCalls.length}`);
    assert(shared.every(list => list.length === 2));
    console.log('  ok 3 concurrent forced BTCMap refreshes made 1 fetch');

    // Forced refresh with hung upstream: stale data returned within the timeout
    const hangCalls = [];
    global.fetch = hangingFetch(hangCalls);
    const stale = await timed(btcmap.fetchMerchants({ forceRefresh: true }));
    assert(!stale.error && stale.value.length === 2, 'stale merchants should be returned');
    assert(stale.ms < MAX_WAIT_MS, `btcmap stale fallback too slow (${stale.ms}ms)`);
    console.log(`  ok btcmap forced refresh + hung upstream returns stale in ${stale.ms}ms`);
}

async function testForcedRefreshNeedsAdmin() {
    await db.initializeDatabase();
    auth.setPassword('test-admin-password', db);

    const seen = [];
    const originalGetMerchantList = btcmap.getMerchantList;
    btcmap.getMerchantList = async (options = {}) => { seen.push(options); return []; };

    const app = express();
    app.use('/api', apiRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();

    try {
        let res = await request(port, '/api/merchants');
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(seen.pop().forceRefresh, false, 'plain read must not force');

        res = await request(port, '/api/merchants?refresh=1');
        assert.strictEqual(res.statusCode, 200, 'public refresh still answers (from cache)');
        assert.strictEqual(seen.pop().forceRefresh, false, 'public ?refresh=1 must not force a refresh');

        res = await request(port, '/api/merchants?refresh=1', { 'x-admin-password': 'wrong' });
        assert.strictEqual(seen.pop().forceRefresh, false, 'wrong password must not force a refresh');

        res = await request(port, '/api/merchants?refresh=1', { 'x-admin-password': 'test-admin-password' });
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(seen.pop().forceRefresh, true, 'admin ?refresh=1 forces a refresh');
        console.log('  ok forced BTCMap refresh is admin-only; public reads unchanged');
    } finally {
        btcmap.getMerchantList = originalGetMerchantList;
        await new Promise(resolve => server.close(resolve));
    }
}

function testRaffleCount() {
    assert.strictEqual(db.getRaffleCount(), db.getAllRaffles().length);
    assert.strictEqual(db.getRaffleCount(), 0);
    db.setSetting('raffle_fund_sats', '100');
    db.createRaffle(939456, 'startup-resilience-hash', 1, 0, null, 100, 100, 'startup-resilience-token', '2030-01-01T00:00:00.000Z');
    assert.strictEqual(db.getRaffleCount(), 1);
    assert.strictEqual(db.getRaffleCount(), db.getAllRaffles().length);
    console.log('  ok getRaffleCount matches getAllRaffles().length');
}

async function main() {
    // AbortSignal.timeout timers are unref'd, so without a ref'd handle Node
    // would exit silently (code 0) while a hung fetch is still pending.
    const keepAlive = setInterval(() => {}, 1000);
    try {
        console.log('Bitcoin service timeouts');
        await testBitcoinTimeouts();
        console.log('Bitcoin service dedupe + stale');
        await testBitcoinDedupeAndStale();
        console.log('BTCMap service timeouts + stale');
        await testBtcmapTimeoutsAndStale();
        console.log('API forced refresh auth');
        await testForcedRefreshNeedsAdmin();
        console.log('Raffle count helper');
        testRaffleCount();
        console.log('startup-resilience tests passed');
    } finally {
        clearInterval(keepAlive);
        global.fetch = realFetch;
        Date.now = realNow;
        for (const suffix of ['', '-wal', '-shm']) {
            try { fs.unlinkSync(databasePath + suffix); } catch (e) { /* not there */ }
        }
    }
}

let finished = false;
process.on('exit', code => {
    if (!finished && code === 0) {
        console.error('startup-resilience tests exited before finishing');
        process.exitCode = 1;
    }
});

main().then(() => { finished = true; process.exit(0); }).catch(err => {
    console.error(err);
    process.exit(1);
});
