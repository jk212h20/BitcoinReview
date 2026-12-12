/**
 * Nostr Wallet Connect (NIP-47) backend for the Lightning service.
 *
 * Used instead of an LND REST node when `NWC_URL` is set (see backend() in
 * lightning.js). It talks to any NWC wallet, for example Alby Hub, over Nostr
 * relays, so no port has to be opened and no macaroon is needed.
 *
 * What NWC can and cannot do, compared to LND:
 *   - can: pay a BOLT11 invoice, make an invoice, look an invoice up
 *   - cannot: hand out on-chain addresses (lightning.js uses a static
 *     DONATION_ADDRESS and watches it through mempool.space)
 *   - cannot: make zero-amount invoices (every invoice made here has an amount)
 *
 * Payment outcomes use the same labels as the LND code, because the claim
 * logic in routes/api.js and routes/admin.js depends on them:
 *   paymentOutcome = 'not_sent'  the wallet definitely did not send it, retry is safe
 *   paymentOutcome = 'unknown'   it may have been sent, never retry, reconcile by hand
 */

const crypto = require('crypto');
const { decode } = require('light-bolt11-decoder');

let sdk = null;
function loadSdk() {
    if (!sdk) sdk = require('@getalby/sdk/nwc');
    return sdk;
}

let client = null;
let clientUrl = null;
let injectedClient = null; // tests only

/* Wallet error codes (NIP-47) that mean "refused before any money moved". */
const NOT_SENT_CODES = new Set([
    'INSUFFICIENT_BALANCE',
    'QUOTA_EXCEEDED',
    'RESTRICTED',
    'UNAUTHORIZED',
    'NOT_IMPLEMENTED',
    'RATE_LIMITED'
]);

const REQUIRED_METHODS = ['pay_invoice', 'make_invoice', 'lookup_invoice'];
// Manual payout mode only receives: it needs no permission to spend.
const RECEIVE_ONLY_METHODS = ['make_invoice', 'lookup_invoice'];

/** True when `error` is the SDK error class of that name. */
function isSdkError(error, className) {
    if (!error) return false;
    const Klass = loadSdk()[className];
    return (Klass && error instanceof Klass) || (error.constructor && error.constructor.name === className);
}

function nwcError(message, code, paymentOutcome) {
    const error = new Error(message);
    error.code = code;
    if (paymentOutcome) error.paymentOutcome = paymentOutcome;
    return error;
}

function isConfigured() {
    return Boolean(injectedClient || process.env.NWC_URL);
}

function getClient() {
    if (injectedClient) return injectedClient;
    const url = process.env.NWC_URL;
    if (!url) {
        throw nwcError('NWC wallet not configured. Set NWC_URL.', 'NWC_NOT_CONFIGURED');
    }
    if (!client || clientUrl !== url) {
        if (client) {
            try { client.close(); } catch (e) { /* already closed */ }
        }
        const { NWCClient } = loadSdk();
        client = new NWCClient({ nostrWalletConnectUrl: url });
        clientUrl = url;
    }
    return client;
}

/** Tests only: use a fake client, or pass null to go back to NWC_URL. */
function setClientForTests(fake) {
    injectedClient = fake || null;
}

function closeClient() {
    if (client) {
        try { client.close(); } catch (e) { /* already closed */ }
    }
    client = null;
    clientUrl = null;
}

/**
 * Decode a BOLT11 invoice locally. Returns the fields lightning.js and the
 * claim route read from LND's decodepayreq (num_satoshis, num_msat).
 * num_msat is kept exact so a 100.9 sat invoice cannot pass as 100 sats.
 */
function decodePayReq(payReq) {
    let decoded;
    try {
        decoded = decode(String(payReq).trim());
    } catch (error) {
        throw nwcError(`Invalid BOLT11 invoice: ${error.message}`, 'NWC_INVALID_INVOICE', 'not_sent');
    }
    const section = name => decoded.sections.find(s => s.name === name);
    const amount = section('amount');
    const hash = section('payment_hash');
    const timestamp = section('timestamp');
    const expiry = section('expiry');
    const msat = amount && amount.value !== undefined && amount.value !== null ? BigInt(amount.value) : 0n;
    const issuedAt = timestamp ? Number(timestamp.value) : null;
    const expirySeconds = expiry ? Number(expiry.value) : 3600;
    return {
        payment_hash: hash ? String(hash.value).toLowerCase() : '',
        num_msat: msat.toString(),
        num_satoshis: (msat / 1000n).toString(),
        timestamp: issuedAt,
        expiry: expirySeconds,
        expires_at: issuedAt ? issuedAt + expirySeconds : null
    };
}

function sha256Hex(hexString) {
    return crypto.createHash('sha256').update(Buffer.from(hexString, 'hex')).digest('hex');
}

/** Map a wallet transaction to the LND-style invoice states lightning.js uses. */
function normalizeInvoice(tx) {
    if (!tx) return { state: 'UNKNOWN', amountSats: 0, amountMsat: 0 };
    let state;
    if (tx.state === 'settled') {
        state = 'SETTLED';
    } else if (tx.state === 'failed') {
        state = 'CANCELED';
    } else if (tx.expires_at && tx.expires_at * 1000 < Date.now()) {
        state = 'EXPIRED';
    } else {
        state = 'OPEN';
    }
    const amountMsat = Number(tx.amount || 0);
    return {
        state,
        amountMsat,
        amountSats: Math.floor(amountMsat / 1000),
        preimage: tx.preimage || '',
        paymentHash: tx.payment_hash || '',
        settledAt: tx.settled_at || null,
        type: tx.type || ''
    };
}

/** Look one invoice or payment up by payment hash. */
async function lookupInvoice(paymentHash) {
    const tx = await getClient().lookupInvoice({ payment_hash: paymentHash });
    return normalizeInvoice(tx);
}

/** Make an invoice with an amount. Returns { bolt11, paymentHash }. */
async function makeInvoice(amountSats, memo, expirySeconds) {
    if (!Number.isInteger(amountSats) || amountSats < 1) {
        throw nwcError('NWC wallets need an invoice amount of at least 1 sat.', 'NWC_AMOUNT_REQUIRED');
    }
    const tx = await getClient().makeInvoice({
        amount: amountSats * 1000,
        description: memo || '',
        expiry: expirySeconds
    });
    const bolt11 = tx && tx.invoice;
    if (!bolt11) {
        throw nwcError('NWC wallet returned no invoice', 'NWC_RESPONSE_INCOMPLETE');
    }
    // Trust the invoice itself, not the field next to it.
    const decoded = decodePayReq(bolt11);
    if (tx.payment_hash && decoded.payment_hash && tx.payment_hash.toLowerCase() !== decoded.payment_hash) {
        throw nwcError('NWC wallet returned an invoice whose hash does not match', 'NWC_RESPONSE_MISMATCH');
    }
    if (decoded.num_msat !== String(amountSats * 1000)) {
        throw nwcError('NWC wallet returned an invoice with a different amount', 'NWC_RESPONSE_MISMATCH');
    }
    return { bolt11, paymentHash: decoded.payment_hash };
}

/**
 * After an unclear failure, ask the wallet what happened to this payment.
 * Returns 'settled' (with preimage), 'failed' or 'unknown'.
 */
async function reconcilePayment(paymentHash) {
    try {
        const tx = await getClient().lookupInvoice({ payment_hash: paymentHash });
        if (tx && tx.type === 'outgoing') {
            if (tx.state === 'settled' && tx.preimage && sha256Hex(tx.preimage) === paymentHash) {
                return { status: 'settled', preimage: tx.preimage, fees: tx.fees_paid };
            }
            if (tx.state === 'failed') return { status: 'failed' };
        }
    } catch (error) {
        /* Cannot tell. Stay on the safe side. */
    }
    return { status: 'unknown' };
}

/**
 * Pay a BOLT11 invoice. Same result shape as the LND path:
 * { payment_hash, payment_preimage }.
 */
async function payInvoice(payReq, amountSats = null) {
    const decoded = decodePayReq(payReq); // throws with paymentOutcome 'not_sent'
    const paymentHash = decoded.payment_hash;
    if (!paymentHash) {
        throw nwcError('Invoice has no payment hash', 'NWC_INVALID_INVOICE', 'not_sent');
    }

    const request = { invoice: String(payReq).trim() };
    if (decoded.num_msat === '0') {
        if (!amountSats) {
            throw nwcError('Invoice has no amount and none was given', 'NWC_AMOUNT_REQUIRED', 'not_sent');
        }
        request.amount = amountSats * 1000;
    }

    const nwcClient = getClient(); // a missing NWC_URL is a definite "not sent"
    let result;
    try {
        result = await nwcClient.payInvoice(request);
    } catch (error) {
        const code = error && error.code ? String(error.code) : '';

        if (isSdkError(error, 'Nip47WalletError') && NOT_SENT_CODES.has(code)) {
            throw nwcError(`NWC payment refused (${code}): ${error.message}`, 'NWC_PAYMENT_REFUSED', 'not_sent');
        }
        // Every relay rejected the request, or we never reached a relay.
        if (isSdkError(error, 'Nip47PublishError') || isSdkError(error, 'Nip47NetworkError')) {
            throw nwcError(`NWC request was not delivered: ${error.message}`, 'NWC_NOT_DELIVERED', 'not_sent');
        }

        // Anything else (timeouts, PAYMENT_FAILED, INTERNAL, odd replies): the
        // wallet may still have paid. Ask it before deciding.
        const outcome = await reconcilePayment(paymentHash);
        if (outcome.status === 'settled') {
            return { payment_hash: paymentHash, payment_preimage: outcome.preimage, reconciled: true };
        }
        if (outcome.status === 'failed') {
            throw nwcError(`NWC payment failed: ${error.message}`, 'NWC_PAYMENT_FAILED', 'not_sent');
        }
        throw nwcError(`NWC payment result unknown (${code || 'error'}): ${error.message}`, 'NWC_PAYMENT_UNKNOWN', 'unknown');
    }

    const preimage = result && result.preimage;
    if (!preimage || !/^[0-9a-fA-F]{64}$/.test(preimage) || sha256Hex(preimage) !== paymentHash) {
        throw nwcError('NWC reply did not contain a preimage that matches the invoice', 'NWC_PAYMENT_RESULT_INCOMPLETE', 'unknown');
    }
    return { payment_hash: paymentHash, payment_preimage: preimage, fees_paid_msat: result.fees_paid };
}

/** Wallet info plus a check that the connection has the permissions we need. */
async function getInfo() {
    const info = await getClient().getInfo();
    const methods = Array.isArray(info.methods) ? info.methods : [];
    const required = require('./payout-mode').isManualPayout() ? RECEIVE_ONLY_METHODS : REQUIRED_METHODS;
    const missing = required.filter(m => !methods.includes(m));
    return { info, methods, missing, canPay: methods.includes('pay_invoice') };
}

module.exports = {
    isConfigured,
    decodePayReq,
    payInvoice,
    makeInvoice,
    lookupInvoice,
    getInfo,
    closeClient,
    setClientForTests,
    REQUIRED_METHODS,
    RECEIVE_ONLY_METHODS
};
