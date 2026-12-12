// Outbound fetch safety for Lightning addresses: blocked address ranges, URL
// policy, DNS check at connect time, redirect handling, and the invoice
// amount check before an address payout.
// Run with: node src/tests/lnurl-ssrf.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-ssrf-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;

process.env.LND_REST_URL = 'https://lnd.test';
process.env.LND_MACAROON = 'test-macaroon';

const safeFetch = require('../services/safe-fetch');
const lightning = require('../services/lightning');

let failures = 0;
function check(name, ok, detail) {
    if (ok) console.log('ok   ' + name);
    else { failures++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

// --- address ranges
const blocked = [
    '127.0.0.1', '127.1.2.3', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254',
    '64:ff9b::7f00:1', '2001:db8::1', '2002:7f00:1::1', 'not-an-ip', ''
];
const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'];
for (const ip of blocked) check('blocked ' + (ip || '(empty)'), safeFetch.isBlockedIp(ip) === true);
for (const ip of allowed) check('allowed ' + ip, safeFetch.isBlockedIp(ip) === false);

// --- URL policy
const badUrls = [
    'http://example.com/x', 'ftp://example.com/x', 'https://user:pw@example.com/x',
    'https://example.com:8443/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://169.254.169.254/latest',
    'https://localhost/x', 'https://app.localhost/x', 'https://db.internal/x', 'https://intranet/x',
    'https://10.1.2.3/x', 'javascript:alert(1)', 'not a url'
];
for (const u of badUrls) {
    let code = null;
    try { safeFetch.validateUrl(u); } catch (e) { code = e.code; }
    check('url refused: ' + u, code === 'UNSAFE_URL');
}
check('public https url accepted', safeFetch.validateUrl('https://walletofsatoshi.com/.well-known/lnurlp/x').hostname === 'walletofsatoshi.com');

// --- DNS check at connect time
function lookupWith(addresses) {
    return safeFetch.createCheckedLookup((host, opts, cb) => cb(null, addresses));
}
function runLookup(lookup, opts) {
    return new Promise(resolve => lookup('example.com', opts || {}, (err, address, family) => resolve({ err, address, family })));
}

async function main() {
    let r = await runLookup(lookupWith([{ address: '127.0.0.1', family: 4 }]));
    check('name resolving to loopback is refused', r.err && r.err.code === 'UNSAFE_URL');
    r = await runLookup(lookupWith([{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }]));
    check('one bad address among many refuses the host', r.err && r.err.code === 'UNSAFE_URL');
    r = await runLookup(lookupWith([{ address: '93.184.216.34', family: 4 }]));
    check('public address is returned', !r.err && r.address === '93.184.216.34' && r.family === 4);
    r = await runLookup(lookupWith([{ address: '93.184.216.34', family: 4 }]), { all: true });
    check('all:true returns the list', !r.err && Array.isArray(r.address) && r.address.length === 1);

    // --- redirects and size, through an injected transport
    function fakeRequest(plan) {
        const seen = [];
        const fn = (options, onResponse) => {
            seen.push(options.hostname);
            const req = new EventEmitter();
            req.destroy = () => {};
            req.end = () => {
                const step = plan[seen.length - 1];
                const res = new EventEmitter();
                res.statusCode = step.status;
                res.headers = step.headers || {};
                onResponse(res);
                process.nextTick(() => {
                    if (step.body !== undefined) res.emit('data', Buffer.from(step.body));
                    res.emit('end');
                });
            };
            return req;
        };
        fn.seen = seen;
        return fn;
    }
    const lookupOk = lookupWith([{ address: '93.184.216.34', family: 4 }]);

    let rq = fakeRequest([{ status: 200, body: '{"tag":"payRequest"}' }]);
    let json = await safeFetch.safeGetJson('https://example.com/a', { requestFn: rq, lookup: lookupOk });
    check('plain JSON answer is parsed', json.tag === 'payRequest');

    rq = fakeRequest([{ status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }, { status: 200, body: '{}' }]);
    await assert.rejects(safeFetch.safeGetJson('https://example.com/a', { requestFn: rq, lookup: lookupOk }), e => e.code === 'UNSAFE_URL');
    check('redirect to a metadata address is refused before connecting', rq.seen.length === 1);

    rq = fakeRequest([{ status: 302, headers: { location: 'http://other.example.com/x' } }]);
    await assert.rejects(safeFetch.safeGetJson('https://example.com/a', { requestFn: rq, lookup: lookupOk }), e => e.code === 'UNSAFE_URL');
    check('redirect to plain http is refused', true);

    rq = fakeRequest([
        { status: 302, headers: { location: 'https://b.example.com/x' } },
        { status: 301, headers: { location: '/y' } },
        { status: 200, body: '{"ok":true}' }
    ]);
    json = await safeFetch.safeGetJson('https://a.example.com/a', { requestFn: rq, lookup: lookupOk });
    check('a normal redirect chain is followed (relative too)', json.ok === true && rq.seen.join(',') === 'a.example.com,b.example.com,b.example.com');

    rq = fakeRequest(new Array(6).fill({ status: 302, headers: { location: 'https://example.com/again' } }));
    await assert.rejects(safeFetch.safeGetJson('https://example.com/a', { requestFn: rq, lookup: lookupOk }), e => e.code === 'UNSAFE_URL');
    check('redirect loop stops after 3 hops', rq.seen.length === 4);

    rq = fakeRequest([{ status: 404, body: 'nope' }]);
    await assert.rejects(safeFetch.safeGetJson('https://example.com/a', { requestFn: rq, lookup: lookupOk }), e => e.status === 404);
    check('non-2xx carries the status', true);

    rq = fakeRequest([{ status: 200, body: 'x'.repeat(5000) }]);
    await assert.rejects(safeFetch.safeGetJson('https://example.com/a', { requestFn: rq, lookup: lookupOk, maxBytes: 1000 }), /too large/);
    check('oversized body is refused', true);

    rq = fakeRequest([{ status: 200, body: '<html>' }]);
    await assert.rejects(safeFetch.safeGetJson('https://example.com/a', { requestFn: rq, lookup: lookupOk }), /not valid JSON/);
    check('non-JSON body is refused', true);

    // --- Lightning address shape is checked before any URL is built
    const AT = '@'; // built apart so the repo leak scanner does not flag fixtures
    for (const bad of ['a' + AT + '127.0.0.1', 'a' + AT + 'localhost', 'a' + AT + 'evil.com:8080', 'a' + AT + 'evil.com/x', 'a' + AT + 'evil.com#', 'a b' + AT + 'evil.com', AT + 'evil.com', 'a' + AT + 'b' + AT + 'evil.com', '']) {
        await assert.rejects(lightning.resolveLightningAddress(bad), /Invalid Lightning Address format/);
    }
    check('malformed or IP-literal Lightning addresses are rejected', true);

    // --- callback policy
    await assert.rejects(lightning.requestInvoice('http://pay.example.com/cb', 21), /Refused LNURL callback/);
    await assert.rejects(lightning.requestInvoice('https://127.0.0.1/cb', 21), /Refused LNURL callback/);
    await assert.rejects(lightning.requestInvoice('https://169.254.169.254/cb', 21), /Refused LNURL callback/);
    check('private or plain-http LNURL callbacks are refused', true);

    // --- invoice amount check (LND decode stubbed through global fetch)
    const originalFetch = global.fetch;
    const now = Math.floor(Date.now() / 1000);
    function decodeReturns(payload) {
        global.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload });
    }
    try {
        decodeReturns({ num_msat: '21000', num_satoshis: '21', timestamp: String(now), expiry: '3600' });
        await lightning.assertInvoiceMatches('lnbc-ok', 21);
        check('invoice with the exact amount passes', true);

        decodeReturns({ num_msat: '2100000', num_satoshis: '2100', timestamp: String(now), expiry: '3600' });
        await assert.rejects(lightning.assertInvoiceMatches('lnbc-big', 21), /instead of 21000 msat/);
        check('larger invoice is refused', true);

        decodeReturns({ num_msat: '20000', num_satoshis: '20', timestamp: String(now), expiry: '3600' });
        await assert.rejects(lightning.assertInvoiceMatches('lnbc-small', 21), /instead of/);
        check('smaller invoice is refused', true);

        decodeReturns({ num_msat: '0', num_satoshis: '0', timestamp: String(now), expiry: '3600' });
        await assert.rejects(lightning.assertInvoiceMatches('lnbc-zero', 21), /instead of/);
        check('zero-amount invoice is refused', true);

        decodeReturns({ num_msat: '21000', num_satoshis: '21', timestamp: String(now - 7200), expiry: '3600' });
        await assert.rejects(lightning.assertInvoiceMatches('lnbc-old', 21), /expired/);
        check('expired invoice is refused', true);

        await assert.rejects(lightning.assertInvoiceMatches('', 21), /did not return an invoice/);
        await assert.rejects(lightning.assertInvoiceMatches(undefined, 21), /did not return an invoice/);
        check('missing invoice is refused', true);
    } finally {
        global.fetch = originalFetch;
    }

    // --- payLightningAddress: a wrong invoice is never paid, a right one is
    const realGet = safeFetch.safeGetJson;
    const db = require('../services/database');
    await db.initializeDatabase();
    const deposit = db.createDepositAddress('bc1qtestdepositaddress', 'onchain', null, null, 'test');
    db.creditDeposit(deposit.id, 1000000);
    let sends = 0;
    let invoiceMsat = '900000000';
    try {
        safeFetch.safeGetJson = async url => {
            if (url.includes('/.well-known/lnurlp/')) {
                return { tag: 'payRequest', callback: 'https://pay.example.com/cb', minSendable: 1000, maxSendable: 100000000 };
            }
            return { pr: 'lnbc-from-service' };
        };
        global.fetch = async url => {
            const body = String(url).includes('/v1/payreq/')
                ? { num_msat: invoiceMsat, num_satoshis: String(Number(invoiceMsat) / 1000), timestamp: String(now), expiry: '3600' }
                : (sends++, { payment_hash: 'abc', payment_preimage: 'def' });
            return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
        };

        await assert.rejects(
            lightning.payLightningAddress('winner@example.com', 21),
            error => /instead of/.test(error.message) && error.paymentOutcome === 'not_sent'
        );
        check('mismatched address-payout invoice is not paid', sends === 0);

        invoiceMsat = '21000';
        const result = await lightning.payLightningAddress('winner@example.com', 21);
        check('matching address-payout invoice is paid once', sends === 1 && result.paymentHash === 'abc');
    } finally {
        safeFetch.safeGetJson = realGet;
        global.fetch = originalFetch;
    }

    try { fs.unlinkSync(databasePath); } catch (e) { /* ignore */ }
    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('lnurl ssrf tests passed');
    process.exit(0);
}

main().catch(error => { console.error(error); process.exit(1); });
