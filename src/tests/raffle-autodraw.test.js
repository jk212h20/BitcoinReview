// Auto-draw watcher logic and catch-up draws. Uses require-cache mocks: no DB, network or email.
const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..', '..');
const rafflePath = path.join(ROOT, 'src', 'services', 'raffle.js');
const dbPath = path.join(ROOT, 'src', 'services', 'database.js');
const bitcoinPath = path.join(ROOT, 'src', 'services', 'bitcoin.js');
const emailPath = path.join(ROOT, 'src', 'services', 'email.js');
const telegramPath = path.join(ROOT, 'src', 'services', 'telegram.js');

function injectMock(resolvedPath, exports) {
    require.cache[resolvedPath] = {
        id: resolvedPath, filename: resolvedPath, loaded: true, exports, children: [],
        paths: Module._nodeModulePaths(path.dirname(resolvedPath))
    };
}

const CURRENT = 939456;
const OLDER_MISSED = 937440;
const OLDER_DRAWN = 935424;

function load({ mode = 'auto', fund = 100000, latestTickets = 3, height = 941000 } = {}) {
    delete require.cache[rafflePath];
    const state = { settings: { raffle_fund_sats: String(fund) }, raffles: { [OLDER_DRAWN]: { id: 1, block_height: OLDER_DRAWN } }, created: [] };
    if (mode) state.settings.raffle_commit_mode = mode;
    const counts = [
        { raffle_block: OLDER_DRAWN, count: 1 },
        { raffle_block: OLDER_MISSED, count: 2 },
        { raffle_block: CURRENT, count: latestTickets },
        { raffle_block: CURRENT + 2016, count: 5 } // future period, not mined yet
    ].filter(row => row.count > 0);
    const db = {
        getSetting: key => state.settings[key] || null,
        setSetting: (key, value) => { state.settings[key] = String(value); },
        findRaffleByBlock: block => state.raffles[block] || null,
        getValidTicketsForBlock: block => Array.from({ length: (counts.find(r => r.raffle_block === block) || { count: 0 }).count }, (_, i) => ({ id: 100 + i, email: `t${i}@example.com`, merchant_name: 'Cafe', review_link: 'https://r/' + i })),
        countValidTicketsForBlock: block => (counts.find(r => r.raffle_block === block) || { count: 0 }).count,
        getTicketBlockCounts: () => counts,
        createRaffle(blockHeight, blockHash, total, index, ticketId, prize, fundBefore) {
            state.created.push({ blockHeight, prize, fundBefore });
            state.raffles[blockHeight] = { id: 50 + state.created.length, block_height: blockHeight };
            state.settings.raffle_fund_sats = String(fundBefore - prize);
            return { id: 50 + state.created.length };
        },
        setRaffleWinnerEmailStatus() {},
        findUserByEmail: () => null
    };
    const bitcoin = {
        getCurrentRaffleBlock: h => Math.floor(h / 2016) * 2016,
        getNextRaffleBlock: h => (Math.floor(h / 2016) + 1) * 2016,
        async getRaffleInfo() {
            return { currentHeight: height, currentRaffleBlock: this.getCurrentRaffleBlock(height), nextRaffleBlock: this.getNextRaffleBlock(height), blocksUntilNext: 1, timeEstimate: '~1 day' };
        },
        async getBlockHash() { return '0000000000000000000000000000000000000000000000000000000000000001'; },
        selectWinnerIndex: (hash, total) => Number(BigInt('0x' + hash) % BigInt(total))
    };
    injectMock(dbPath, db);
    injectMock(bitcoinPath, bitcoin);
    injectMock(emailPath, { async sendWinnerEmail() { return { success: true, messageId: 'm' }; } });
    injectMock(telegramPath, { notifyRaffleResult: () => Promise.resolve(), notifyWinner: () => Promise.resolve() });
    return { raffle: require(rafflePath), state };
}

async function main() {
    /* Default mode is auto, even when the setting does not exist (old databases). */
    let { raffle, state } = load({ mode: null });
    assert.strictEqual(raffle.getDrawMode(), 'auto');
    let outcome = await raffle.autoDrawIfDue();
    assert.strictEqual(outcome.action, 'committed');
    assert.strictEqual(outcome.block, CURRENT);
    assert.strictEqual(state.created.length, 1);
    assert.strictEqual(state.created[0].prize, 50000, 'half of the pool');
    /* A second tick must not draw again. */
    assert.strictEqual((await raffle.autoDrawIfDue()).action, 'none');
    assert.strictEqual(state.created.length, 1);
    console.log('✅ auto mode draws the latest mined period once');

    ({ raffle, state } = load({ mode: 'manual' }));
    outcome = await raffle.autoDrawIfDue();
    assert.strictEqual(outcome.action, 'manual_due');
    assert.strictEqual(state.created.length, 0, 'manual mode never draws by itself');
    console.log('✅ manual mode only reports that a draw is due');

    ({ raffle, state } = load({ latestTickets: 0 }));
    assert.strictEqual((await raffle.autoDrawIfDue()).action, 'no_tickets');
    assert.strictEqual(state.created.length, 0);

    ({ raffle, state } = load({ fund: 1 }));
    assert.strictEqual((await raffle.autoDrawIfDue()).action, 'no_prize');
    assert.strictEqual(state.created.length, 0);
    console.log('✅ empty pool or no tickets never draws');

    /* Missed periods: mined, with tickets, no raffle. Not drawn, not future. */
    ({ raffle, state } = load());
    let missed = await raffle.getMissedPeriods();
    assert.deepStrictEqual(missed.map(p => p.block), [OLDER_MISSED, CURRENT]);
    assert.strictEqual(missed.find(p => p.block === CURRENT).latest, true);
    assert.strictEqual(missed.find(p => p.block === OLDER_MISSED).approvedTickets, 2);
    console.log('✅ missed periods exclude drawn and future periods');

    /* Auto draw does not touch older periods. */
    await raffle.autoDrawIfDue();
    assert.deepStrictEqual(state.created.map(c => c.blockHeight), [CURRENT]);
    missed = await raffle.getMissedPeriods();
    assert.deepStrictEqual(missed.map(p => p.block), [OLDER_MISSED]);

    /* Catch-up draw of an older period works, and only for a missed one. */
    const result = await raffle.commitRealRaffle({ notifyWinner: false, blockHeight: OLDER_MISSED });
    assert.strictEqual(result.blockHeight, OLDER_MISSED);
    assert.strictEqual(result.startBlock, OLDER_MISSED - 2016);
    assert.strictEqual(result.totalTickets, 2);
    assert.deepStrictEqual(state.created.map(c => c.blockHeight), [CURRENT, OLDER_MISSED]);
    for (const bad of [OLDER_DRAWN, CURRENT + 2016, 12345, 'abc', OLDER_MISSED]) {
        await assert.rejects(() => raffle.commitRealRaffle({ notifyWinner: false, blockHeight: bad }), error => error.code === 'NOT_DUE', `must reject ${bad}`);
    }
    console.log('✅ catch-up draw works only for a missed period, once');

    console.log('✅ All auto-draw tests passed');
}

main().catch(error => {
    console.error(`❌ ${error.stack || error.message}`);
    process.exit(1);
});
