/**
 * Lightning Network service
 * Talks to a Lightning wallet through one of two backends:
 *   - 'lnd': an LND node over its REST API (LND_REST_URL + LND_MACAROON)
 *   - 'nwc': any Nostr Wallet Connect wallet such as Alby Hub (NWC_URL),
 *            see lightning-nwc.js
 * Handles Lightning Address resolution and payments
 */

const db = require('./database');
const nwc = require('./lightning-nwc');
const safeFetch = require('./safe-fetch');

const LND_REST_URL = process.env.LND_REST_URL;
const LND_MACAROON = process.env.LND_MACAROON;

/**
 * Which backend is active. LIGHTNING_BACKEND=lnd|nwc decides explicitly, so
 * switching back to LND is one variable. Without it: NWC only when NWC_URL is
 * set and LND is not configured, otherwise LND (the original behaviour).
 */
function backend() {
    const wanted = String(process.env.LIGHTNING_BACKEND || '').toLowerCase();
    if (wanted === 'lnd' || wanted === 'nwc') return wanted;
    const hasLnd = Boolean(process.env.LND_REST_URL && process.env.LND_MACAROON);
    return !hasLnd && nwc.isConfigured() ? 'nwc' : 'lnd';
}

function useNwc() {
    return backend() === 'nwc';
}

// Invoices older than this cannot be open any more (the longest expiry we set is 30 days).
const NWC_INVOICE_LOOKBACK_MS = 31 * 24 * 60 * 60 * 1000;
const MEMPOOL_API = 'https://mempool.space/api';
const DEPOSIT_MIN_CONFIRMATIONS = Math.max(0, parseInt(process.env.DEPOSIT_MIN_CONFIRMATIONS || '1', 10) || 0);

// ── Site-scoped spending guard ──────────────────────────────────────────
// The LND node is shared with other sites, so its channel balance is NOT
// the right ceiling for what THIS site can pay out. We compute an internal
// budget from the local SQLite ledger:
//
//   getSiteAvailableSats() = totalDonated − totalPaidOut
//
// Every pay path goes through assertWithinBudget(sats) before touching LND.
// If a future bug or misconfiguration tried to send more than this site has
// ever received and not yet paid out, the call fails fast with a clear error
// instead of draining a sibling site's funds.
//
// Pending committed-but-unpaid raffles are NOT subtracted here, because
// when they DO pay they go through this same chokepoint — the guard fires
// at pay time, not commit time. (Commit time has its own check in admin.js.)
function getSiteAvailableSats() {
    const allDeposits = db.getAllDepositAddresses() || [];
    const totalDonated = allDeposits
        .filter(d => d.received_at && d.amount_received_sats > 0)
        .reduce((s, d) => s + (d.amount_received_sats || 0), 0);

    const allRaffles = db.getAllRaffles() || [];
    const totalPaidOut = allRaffles
        .filter(r => r.paid_at && r.prize_amount_sats > 0)
        .reduce((s, r) => s + (r.prize_amount_sats || 0), 0);

    return Math.max(0, totalDonated - totalPaidOut);
}

function assertWithinBudget(amountSats, context) {
    const available = getSiteAvailableSats();
    if (amountSats > available) {
        const err = new Error(
            `Refusing to pay ${amountSats.toLocaleString()} sats: this site only has ` +
            `${available.toLocaleString()} sats available in its ledger ` +
            `(donations − payouts). The shared LND node has more, but it belongs to ` +
            `other sites. Top up the raffle fund with a real donation first.` +
            (context ? ` (context: ${context})` : '')
        );
        err.code = 'BUDGET_EXCEEDED';
        err.available = available;
        err.requested = amountSats;
        throw err;
    }
}

// In-memory cache for deposit info
let depositCache = {
    onchainAddress: null,
    lightningInvoice: null,  // zero-amount invoice bolt11
    lightningPaymentHash: null,
    lastChecked: 0,
    lastExpiryCheck: 0       // track when we last checked expiry
};

// How often to re-check invoice expiry (5 minutes)
const EXPIRY_CHECK_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Make an authenticated request to the LND REST API
 */
async function lndRequest(path, method = 'GET', body = null) {
    if (!LND_REST_URL || !LND_MACAROON) {
        throw new Error('LND node not configured. Set LND_REST_URL and LND_MACAROON.');
    }

    const url = `${LND_REST_URL}${path}`;
    const options = {
        method,
        headers: {
            'Grpc-Metadata-macaroon': LND_MACAROON,
            'Content-Type': 'application/json'
        }
    };

    // Skip TLS verification for Voltage nodes (they use self-signed certs)
    if (body) {
        options.body = JSON.stringify(body);
    }

    let response;
    try {
        response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
    } catch (fetchErr) {
        const error = new Error(`LND connection failed (${path}): ${fetchErr.message}`);
        error.code = 'LND_TRANSPORT_ERROR';
        error.paymentOutcome = 'unknown';
        throw error;
    }
    
    if (!response.ok) {
        const errorText = await response.text();
        const error = new Error(`LND API error (${response.status} on ${path}): ${errorText}`);
        error.code = 'LND_API_ERROR';
        error.httpStatus = response.status;
        error.paymentOutcome = 'unknown';
        throw error;
    }

    try {
        return await response.json();
    } catch (parseError) {
        const error = new Error(`Invalid JSON response from LND (${path}): ${parseError.message}`);
        error.code = 'LND_RESPONSE_ERROR';
        error.paymentOutcome = 'unknown';
        throw error;
    }
}

/**
 * Get node info (alias, pubkey, etc.)
 */
async function getNodeInfo() {
    return await lndRequest('/v1/getinfo');
}

/**
 * Get wallet balance (on-chain)
 */
async function getWalletBalance() {
    return await lndRequest('/v1/balance/blockchain');
}

/**
 * Get channel balance (Lightning)
 */
async function getChannelBalance() {
    return await lndRequest('/v1/balance/channels');
}

/**
 * Decode a BOLT11 payment request
 */
async function decodePayReq(payReq) {
    if (useNwc()) return nwc.decodePayReq(payReq);
    return await lndRequest(`/v1/payreq/${payReq}`);
}

/**
 * Pay a BOLT11 invoice
 * Returns payment result with payment_hash and payment_preimage
 *
 * SAFETY: All payments are clamped to this site's ledger budget
 * (donations − payouts). The shared LND node may have more funds, but
 * those belong to other sites. See assertWithinBudget() above.
 */
async function payInvoice(payReq, amountSats = null) {
    // If the caller provided an amount, check it directly. Otherwise decode
    // the invoice to find out what we're committing to before contacting LND.
    let payAmount = amountSats;
    if (payAmount == null) {
        try {
            const decoded = await decodePayReq(payReq);
            payAmount = parseInt(decoded.num_satoshis || decoded.numSatoshis || '0');
        } catch (error) {
            /* The payment request was not sent to the payment endpoint. */
            error.code = 'PAYMENT_PRECHECK_FAILED';
            error.paymentOutcome = 'not_sent';
            throw error;
        }
    }
    if (payAmount > 0) {
        try {
            assertWithinBudget(payAmount, 'payInvoice');
        } catch (error) {
            /* The budget check runs before the payment endpoint is called. */
            error.paymentOutcome = 'not_sent';
            throw error;
        }
    }

    if (useNwc()) {
        return await nwc.payInvoice(payReq, amountSats);
    }

    const body = {
        payment_request: payReq,
        fee_limit: {
            fixed: '100' // Max 100 sats fee
        }
    };

    // If amount specified (for zero-amount invoices)
    if (amountSats) {
        body.amt = String(amountSats);
    }

    // Use v1 synchronous send endpoint
    const paymentResult = await lndRequest('/v1/channels/transactions', 'POST', body);
    if (paymentResult.payment_error) {
        const error = new Error(`LND payment failed: ${paymentResult.payment_error}`);
        error.code = 'LND_PAYMENT_FAILED';
        error.paymentOutcome = 'not_sent';
        throw error;
    }
    if (!paymentResult.payment_hash) {
        const error = new Error('LND payment response did not include payment_hash');
        error.code = 'LND_PAYMENT_RESULT_INCOMPLETE';
        error.paymentOutcome = 'unknown';
        throw error;
    }
    return paymentResult;
}

/**
 * Check if a Lightning Address uses BIP-353 (DNS TXT records with Bolt12 offers)
 * instead of traditional LNURL. Returns the Bolt12 offer if found, null otherwise.
 */
async function checkBip353(user, domain) {
    try {
        const dnsName = `${user}.user._bitcoin-payment.${domain}`;
        const url = `https://dns.google/resolve?name=${encodeURIComponent(dnsName)}&type=TXT`;
        const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) return null;
        const data = await response.json();
        if (data.Answer) {
            for (const answer of data.Answer) {
                const txt = (answer.data || '').replace(/^"|"$/g, '');
                if (txt.includes('lno=')) {
                    return txt; // BIP-353 record found with Bolt12 offer
                }
            }
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * Resolve a Lightning Address to LNURL-pay metadata
 * Lightning Address format: user@domain.com
 * Resolves to: https://domain.com/.well-known/lnurlp/user
 * 
 * Falls back to BIP-353 check if LNURL resolution fails, to provide
 * a helpful error message for Bolt12-only addresses (e.g., @phoenixwallet.me)
 */
async function resolveLightningAddress(address) {
    // Strict shape: the domain goes into a URL, so it must be a plain host name
    // (no port, path, credentials or IP literal).
    const match = /^([a-z0-9._+-]{1,64})@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/i.exec(String(address || '').trim());
    if (!match) {
        throw new Error('Invalid Lightning Address format. Expected user@domain.com');
    }
    const user = match[1];
    const domain = match[2].toLowerCase();
    const url = `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`;

    console.log(`Resolving Lightning Address: ${address} -> ${url}`);

    let data;
    try {
        data = await safeFetch.safeGetJson(url);
    } catch (fetchErr) {
        if (fetchErr.code === 'UNSAFE_URL') {
            throw new Error(`Refused to contact ${domain} for Lightning Address resolution: ${fetchErr.message}`);
        }
        if (fetchErr.status) {
            throw new Error(`Failed to resolve Lightning Address ${address}: ${fetchErr.status}`);
        }
        // LNURL resolution failed: check if this is a BIP-353/Bolt12 address
        const bip353 = await checkBip353(user, domain);
        if (bip353) {
            throw new Error(
                `${address} uses BIP-353/Bolt12 (not LNURL). ` +
                `This address only works with Bolt12-compatible wallets (e.g., Phoenix-to-Phoenix). ` +
                `Our LND node cannot pay Bolt12 offers. ` +
                `The reviewer needs a standard LNURL Lightning Address (e.g., Wallet of Satoshi, Alby, Coinos, etc.)`
            );
        }
        throw new Error(`Failed to connect to ${domain} for Lightning Address resolution: ${fetchErr.message}`);
    }

    if (data.status === 'ERROR') {
        throw new Error(`Lightning Address error: ${data.reason}`);
    }

    if (data.tag !== 'payRequest') {
        throw new Error(`Unexpected LNURL tag: ${data.tag}`);
    }

    if (typeof data.callback !== 'string') {
        throw new Error('Lightning Address response has no callback');
    }

    return {
        callback: data.callback,
        minSendable: data.minSendable, // millisats
        maxSendable: data.maxSendable, // millisats
        metadata: data.metadata,
        domain
    };
}

/**
 * Request an invoice from a Lightning Address LNURL-pay endpoint
 * Amount is in sats, converted to millisats for the request
 */
async function requestInvoice(callback, amountSats, comment = '') {
    const amountMsats = amountSats * 1000;
    let callbackUrl;
    try {
        callbackUrl = safeFetch.validateUrl(callback);
    } catch (error) {
        throw new Error(`Refused LNURL callback: ${error.message}`);
    }
    callbackUrl.searchParams.set('amount', String(amountMsats));
    if (comment) {
        callbackUrl.searchParams.set('comment', comment);
    }
    const url = callbackUrl.href;

    console.log(`Requesting invoice for ${amountSats} sats from ${callbackUrl.hostname}`);

    let data;
    try {
        data = await safeFetch.safeGetJson(url);
    } catch (fetchErr) {
        if (fetchErr.status) {
            throw new Error(`Failed to request invoice: ${fetchErr.status}`);
        }
        throw new Error(`Failed to connect to LNURL callback for invoice request: ${fetchErr.message}`);
    }

    if (data.status === 'ERROR') {
        throw new Error(`Invoice request error: ${data.reason}`);
    }

    return {
        pr: data.pr, // BOLT11 payment request
        routes: data.routes,
        successAction: data.successAction
    };
}

/**
 * Refuse an invoice that does not ask for exactly the amount we requested.
 * The invoice comes from a third party; without this check a malicious
 * address service could return a larger one that still fits the site budget.
 * Throws before any payment is attempted.
 */
async function assertInvoiceMatches(payReq, amountSats) {
    if (typeof payReq !== 'string' || !payReq) {
        throw new Error('LNURL service did not return an invoice');
    }
    const decoded = await decodePayReq(payReq);
    const askedMsat = decoded.num_msat !== undefined && decoded.num_msat !== null && decoded.num_msat !== ''
        ? BigInt(decoded.num_msat)
        : BigInt(parseInt(decoded.num_satoshis || '0', 10) || 0) * 1000n;
    if (askedMsat !== BigInt(amountSats) * 1000n) {
        throw new Error(`LNURL service returned an invoice for ${askedMsat} msat instead of ${BigInt(amountSats) * 1000n} msat`);
    }
    const issuedAt = Number(decoded.timestamp || 0);
    const lifetime = Number(decoded.expiry || 0);
    if (issuedAt && lifetime && Date.now() / 1000 > issuedAt + lifetime - 30) {
        throw new Error('LNURL service returned an invoice that is already expired');
    }
}

/**
 * Pay a Lightning Address a specific amount in sats
 * Full flow: resolve address -> request invoice -> pay invoice
 *
 * SAFETY: Refuses to pay more than this site's available ledger balance.
 * The shared LND node may have plenty more — those funds belong to other
 * sites. The check fires BEFORE LNURL callback resolution so we don't
 * leak any side-effects on a refused payment.
 */
async function payLightningAddress(address, amountSats, comment = '') {
    /* Everything before payInvoice never touches the payment endpoint, so a
       failure here is a definite "not sent" and the caller may retry safely. */
    let invoiceData;
    try {
        assertWithinBudget(amountSats, 'payLightningAddress→' + address);
        console.log(`💸 Paying ${amountSats} sats to ${address}...`);

        // Step 1: Resolve Lightning Address
        const lnurlData = await resolveLightningAddress(address);

        // Validate amount is within bounds
        const minSats = Math.ceil(lnurlData.minSendable / 1000);
        const maxSats = Math.floor(lnurlData.maxSendable / 1000);

        if (amountSats < minSats) {
            throw new Error(`Amount ${amountSats} sats is below minimum ${minSats} sats`);
        }
        if (amountSats > maxSats) {
            throw new Error(`Amount ${amountSats} sats exceeds maximum ${maxSats} sats`);
        }

        // Step 2: Request invoice
        invoiceData = await requestInvoice(lnurlData.callback, amountSats, comment);
        await assertInvoiceMatches(invoiceData.pr, amountSats);
        console.log(`📄 Got invoice: ${invoiceData.pr.substring(0, 40)}...`);
    } catch (error) {
        if (!error.paymentOutcome) error.paymentOutcome = 'not_sent';
        throw error;
    }

    // Step 3: Pay the invoice
    const paymentResult = await payInvoice(invoiceData.pr);
    console.log(`✅ Payment sent!`);

    return {
        success: true,
        address,
        amountSats,
        paymentHash: paymentResult.payment_hash,
        paymentPreimage: paymentResult.payment_preimage,
        invoice: invoiceData.pr,
        successAction: invoiceData.successAction
    };
}

/**
 * Check if LND node is configured and reachable
 */
async function isConfigured() {
    if (useNwc()) {
        if (!nwc.isConfigured()) {
            return { configured: false, reason: 'NWC_URL not set' };
        }
        try {
            const { info, methods, missing, canPay } = await nwc.getInfo();
            if (missing.length) {
                return {
                    configured: false,
                    reason: `NWC connection is missing permissions: ${missing.join(', ')}`
                };
            }
            return {
                configured: true,
                backend: 'nwc',
                alias: info.alias,
                pubkey: info.pubkey,
                synced: true,
                blockHeight: info.block_height,
                methods,
                canPay,
                // Manual mode never pays: a connection that can spend is more access than needed.
                warning: (require('./payout-mode').isManualPayout() && canPay)
                    ? 'PAYOUT_MODE=manual, but this NWC connection can pay invoices. Remove pay_invoice in the wallet to make it receive-only.'
                    : undefined
            };
        } catch (error) {
            return { configured: false, reason: error.message };
        }
    }

    if (!LND_REST_URL || !LND_MACAROON) {
        return { configured: false, reason: 'LND_REST_URL or LND_MACAROON not set' };
    }

    try {
        const info = await getNodeInfo();
        return {
            configured: true,
            alias: info.alias,
            pubkey: info.identity_pubkey,
            synced: info.synced_to_chain,
            blockHeight: info.block_height
        };
    } catch (error) {
        return { configured: false, reason: error.message };
    }
}

// ============================================================
// Deposit Address Management (on-chain + lightning donations)
// ============================================================

/**
 * Generate a new on-chain address from LND and track it in DB
 */
async function generateOnChainAddress() {
    if (useNwc()) return ensureStaticOnchainAddress();
    const result = await lndRequest('/v2/wallet/address/next', 'POST', {
        type: 'TAPROOT_PUBKEY',
        account: 'default'
    });
    const address = result.addr;
    
    // Deactivate old on-chain addresses
    db.deactivateAllDepositAddresses('onchain');
    
    // Store in DB
    db.createDepositAddress(address, 'onchain');
    
    // Update cache
    depositCache.onchainAddress = address;
    console.log(`🏠 New on-chain deposit address: ${address}`);
    return address;
}

/**
 * NWC has no on-chain support, so donations use one fixed address (the
 * DONATION_ADDRESS variable, taken from the wallet) and checkStaticOnchainDeposits()
 * finds the payments through mempool.space. Returns null when it is not set.
 * Any older address in the database (from a previous LND node) is retired so
 * it stops being shown.
 */
function ensureStaticOnchainAddress() {
    const address = (process.env.DONATION_ADDRESS || '').trim();
    if (!address) {
        depositCache.onchainAddress = null;
        return null;
    }
    const active = db.getActiveDepositAddress('onchain');
    if (!active || active.address !== address) {
        db.deactivateAllDepositAddresses('onchain');
        db.createDepositAddress(address, 'onchain', null, null, 'static address (NWC mode)');
    }
    depositCache.onchainAddress = address;
    return address;
}

/**
 * Create a Lightning invoice (zero-amount or specified amount) and track in DB
 * Zero-amount donation invoices get 30-day expiry (no volatility concern for donations).
 * LND custom-amount invoices get 7-day expiry; NWC uses one hour for wallet compatibility.
 */
async function createDonationInvoice(amountSats = 0, memo = 'Donation to Reviews Raffle') {
    if (useNwc()) {
        if (!(amountSats > 0)) {
            const err = new Error('NWC wallets cannot make zero-amount invoices. Give an amount.');
            err.code = 'NWC_AMOUNT_REQUIRED';
            throw err;
        }
        const { bolt11, paymentHash } = await nwc.makeInvoice(amountSats, memo, 3600);
        db.createDepositAddress(bolt11, 'lightning', bolt11, paymentHash, `${memo} (${amountSats} sats)`);
        console.log(`⚡ Created ${amountSats} sat Lightning invoice (NWC)`);
        return { bolt11, paymentHash };
    }

    const expiry = amountSats === 0 ? '2592000' : '604800'; // 30 days for zero-amount, 7 days for custom
    const body = { memo, expiry };
    if (amountSats > 0) {
        body.value = String(amountSats);
    }
    
    const result = await lndRequest('/v1/invoices', 'POST', body);
    const bolt11 = result.payment_request;
    const paymentHash = Buffer.from(result.r_hash, 'base64').toString('hex');
    
    // Only track zero-amount invoices as the "active" cached one
    if (amountSats === 0) {
        db.deactivateAllDepositAddresses('lightning');
        db.createDepositAddress(bolt11, 'lightning', bolt11, paymentHash, memo);
        depositCache.lightningInvoice = bolt11;
        depositCache.lightningPaymentHash = paymentHash;
        console.log(`⚡ New zero-amount Lightning invoice cached`);
    } else {
        // Track custom-amount invoices too but don't make them the active cached one
        db.createDepositAddress(bolt11, 'lightning', bolt11, paymentHash, `${memo} (${amountSats} sats)`);
        console.log(`⚡ Created ${amountSats} sat Lightning invoice`);
    }
    
    return { bolt11, paymentHash };
}

/**
 * Check if the cached Lightning invoice is expired by looking it up on LND.
 * Returns true if expired or cancelled, false if still open.
 */
async function isInvoiceExpired() {
    if (!depositCache.lightningPaymentHash) return true;
    try {
        const hashBase64 = Buffer.from(depositCache.lightningPaymentHash, 'hex').toString('base64')
            .replace(/\+/g, '-').replace(/\//g, '_');
        const invoice = await lndRequest(`/v2/invoices/lookup?payment_hash=${hashBase64}`);
        // OPEN = still valid, SETTLED = paid, CANCELLED/EXPIRED = expired
        return invoice.state !== 'OPEN';
    } catch (err) {
        // If we can't look it up, assume expired to be safe
        return true;
    }
}

/**
 * Get the current active deposit info from cache.
 * This is the FAST path used by page routes — returns cached data instantly.
 * Never makes external API calls. The cache is warmed on startup and
 * refreshed in the background by refreshDepositInfoIfNeeded().
 */
function getDepositInfoCached() {
    return {
        onchainAddress: depositCache.onchainAddress,
        lightningInvoice: depositCache.lightningInvoice
    };
}

/**
 * Get the current active deposit info (from cache or DB)
 * Auto-rotates the Lightning invoice if it has expired.
 * This is the SLOW path — only called during warmup and background refresh.
 */
async function getDepositInfo() {
    if (useNwc()) {
        // No standing zero-amount invoice with NWC: visitors generate an
        // invoice with an amount. An invoice cached from an old LND node is dropped.
        ensureStaticOnchainAddress();
        depositCache.lightningInvoice = null;
        depositCache.lightningPaymentHash = null;
        depositCache.lastExpiryCheck = Date.now();
        return {
            onchainAddress: depositCache.onchainAddress,
            lightningInvoice: null
        };
    }

    // Try to load from DB if cache is empty
    if (!depositCache.onchainAddress || !depositCache.lightningInvoice) {
        const onchain = db.getActiveDepositAddress('onchain');
        const lightning = db.getActiveDepositAddress('lightning');
        
        if (onchain) depositCache.onchainAddress = onchain.address;
        if (lightning) {
            depositCache.lightningInvoice = lightning.invoice;
            depositCache.lightningPaymentHash = lightning.payment_hash;
        }
    }
    
    // Generate on-chain address if missing
    if (!depositCache.onchainAddress) {
        await generateOnChainAddress();
    }
    
    // Generate Lightning invoice if missing, or rotate if expired
    if (!depositCache.lightningInvoice) {
        await createDonationInvoice(0);
    } else {
        // Check if current invoice is expired and rotate if so
        const expired = await isInvoiceExpired();
        if (expired) {
            console.log('⚡ Cached Lightning invoice expired — generating new one');
            await createDonationInvoice(0);
        }
    }
    
    depositCache.lastExpiryCheck = Date.now();
    
    return {
        onchainAddress: depositCache.onchainAddress,
        lightningInvoice: depositCache.lightningInvoice
    };
}

/**
 * Background refresh: checks invoice expiry periodically (every 5 min).
 * Called from the deposit polling interval — NOT from page routes.
 */
async function refreshDepositInfoIfNeeded() {
    const now = Date.now();
    if ((now - depositCache.lastExpiryCheck) >= EXPIRY_CHECK_INTERVAL_MS) {
        try {
            await getDepositInfo();
        } catch (err) {
            console.warn('⚠️  Background deposit refresh error:', err.message);
        }
    }
}

/**
 * Check if the active on-chain address received funds; rotate if so
 */
/**
 * Sats an LND wallet transaction paid to one specific deposit address, or 0
 * when it must not be credited (yet).
 *
 * A transaction is credited only when
 *  - the wallet's net change is positive (outgoing and internal moves are not donations),
 *  - it has the required confirmations (default 1; DEPOSIT_MIN_CONFIRMATIONS), and
 *  - the amount can be attributed to this address: the sum of the outputs that
 *    pay it (LND output_details), never the transaction total. Without
 *    output_details only a transaction with this address as its single
 *    destination is credited. Anything else is left for the operator.
 */
function incomingSatsToAddress(tx, address, minConfirmations = DEPOSIT_MIN_CONFIRMATIONS) {
    if (!tx || !address) return 0;
    const net = parseInt(tx.amount, 10) || 0;
    if (net <= 0) return 0;
    if ((parseInt(tx.num_confirmations, 10) || 0) < minConfirmations) return 0;
    if (Array.isArray(tx.output_details) && tx.output_details.length > 0) {
        const toAddress = tx.output_details
            .filter(output => output && output.address === address)
            .reduce((sum, output) => sum + (parseInt(output.amount, 10) || 0), 0);
        return Math.max(0, Math.min(toAddress, net));
    }
    if (Array.isArray(tx.dest_addresses) && tx.dest_addresses.length === 1 && tx.dest_addresses[0] === address) {
        return net;
    }
    if (Array.isArray(tx.dest_addresses) && tx.dest_addresses.includes(address)) {
        console.warn(`⚠️  Transaction ${String(tx.tx_hash || '').substring(0, 12)}... pays ${address} together with other outputs and LND gave no output details; not credited automatically`);
    }
    return 0;
}

/**
 * Check if the active on-chain address received funds; rotate if so
 */
async function checkOnChainDeposits() {
    if (useNwc()) return checkStaticOnchainDeposits();
    if (!depositCache.onchainAddress) return;
    
    try {
        // List on-chain transactions and check for our address
        const txns = await lndRequest('/v1/transactions');
        if (!txns.transactions) return;
        
        for (const tx of txns.transactions) {
            const amountSats = incomingSatsToAddress(tx, depositCache.onchainAddress);
            if (amountSats > 0) {
                console.log(`💰 On-chain deposit detected: ${amountSats} sats to ${depositCache.onchainAddress}`);
                
                // Mark received in DB
                const dbAddr = db.getDepositAddressByAddress(depositCache.onchainAddress);
                if (dbAddr && dbAddr.is_active) {
                    // Mark received and add to the fund in one step; false if already counted
                    const credit = db.creditDeposit(dbAddr.id, amountSats);
                    if (credit.credited) {
                        console.log(`🎯 Raffle fund updated: +${amountSats} = ${credit.fundSats} sats`);
                        // Generate new address
                        await generateOnChainAddress();
                    }
                }
                break;
            }
        }
    } catch (err) {
        console.warn('⚠️  Error checking on-chain deposits:', err.message);
    }
}

const MEMPOOL_PAGE_SIZE = 25;       // confirmed transactions per mempool.space page
const MEMPOOL_MAX_PAGES = 40;       // upper bound per check: 1000 transactions

async function mempoolJson(path) {
    const response = await fetch(`${MEMPOOL_API}${path}`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`mempool.space returned ${response.status}`);
    return response.json();
}

/**
 * Block height from which donations to the static address count. Fixed the
 * first time the address is watched, so history from before this site used the
 * address (or a re-used address) is never imported as a donation. A deployment
 * that already credited transactions from this address keeps counting from the
 * start. Set NWC_ONCHAIN_BASELINE_HEIGHT to choose another height.
 */
async function getStaticBaselineHeight(address) {
    const key = `onchain_baseline_height:${address}`;
    const stored = db.getSetting(key);
    if (stored !== null && stored !== undefined && stored !== '') return parseInt(stored, 10) || 0;

    let height;
    const override = parseInt(process.env.NWC_ONCHAIN_BASELINE_HEIGHT || '', 10);
    if (Number.isFinite(override) && override >= 0) {
        height = override;
    } else {
        const alreadyCredited = (db.getAllDepositAddresses() || []).some(
            row => row.type === 'onchain_tx' && row.address === address
        );
        height = alreadyCredited ? 0 : parseInt(await mempoolJson('/blocks/tip/height'), 10);
    }
    if (!Number.isFinite(height) || height < 0) throw new Error('Could not determine the on-chain baseline height');
    db.setSetting(key, String(height));
    console.log(`💰 Watching ${address} for on-chain donations from block ${height}`);
    return height;
}

/**
 * Every confirmed transaction of the address at or above baselineHeight,
 * newest first, following mempool.space pagination (25 per page).
 */
async function listConfirmedTxs(address, baselineHeight) {
    const result = [];
    let page = await mempoolJson(`/address/${address}/txs`);
    for (let pages = 0; pages < MEMPOOL_MAX_PAGES; pages++) {
        if (!Array.isArray(page)) throw new Error('Unexpected mempool.space answer');
        const confirmed = page.filter(tx => tx && tx.txid && tx.status && tx.status.confirmed);
        let reachedBaseline = false;
        for (const tx of confirmed) {
            if ((tx.status.block_height || 0) < baselineHeight) { reachedBaseline = true; continue; }
            result.push(tx);
        }
        if (reachedBaseline || confirmed.length < MEMPOOL_PAGE_SIZE) break;
        const last = confirmed[confirmed.length - 1].txid;
        page = await mempoolJson(`/address/${address}/txs/chain/${last}`);
    }
    return result;
}

/**
 * NWC mode: find payments to the static donation address through mempool.space.
 * Each confirmed transaction at or after the baseline height is credited once
 * (its txid is stored in the payment_hash column of a row of type 'onchain_tx').
 * A transaction that spends from the address is skipped, so change sent back to
 * it is not counted as a donation. A row left uncredited by a crash is credited
 * on the next pass.
 */
async function checkStaticOnchainDeposits(forAddress = null) {
    const address = forAddress || depositCache.onchainAddress;
    if (!address) return;
    try {
        const baseline = await getStaticBaselineHeight(address);
        const txs = await listConfirmedTxs(address, baseline);

        for (const tx of txs) {
            const spendsFromAddress = (tx.vin || []).some(
                input => input.prevout && input.prevout.scriptpubkey_address === address
            );
            if (spendsFromAddress) continue;
            const amountSats = (tx.vout || [])
                .filter(output => output.scriptpubkey_address === address)
                .reduce((sum, output) => sum + (output.value || 0), 0);
            if (amountSats <= 0) continue;

            let row = db.getDepositAddressByPaymentHash(tx.txid);
            if (row && row.received_at) continue; // already credited
            if (!row) row = db.createDepositAddress(address, 'onchain_tx', null, tx.txid, 'on-chain donation');
            // Mark received and add to the fund in one step; false if already counted
            const credit = db.creditDeposit(row.id, amountSats);
            if (credit.credited) {
                console.log(`💰 On-chain deposit credited: ${amountSats} sats (tx ${tx.txid.substring(0, 12)}...). Fund ${credit.fundSats - amountSats} -> ${credit.fundSats}`);
            }
        }
    } catch (err) {
        console.warn('⚠️  Error checking on-chain deposits:', err.message);
    }
}

/**
 * Look up one tracked invoice on whichever backend is active.
 * Returns { settled, amountSats } or throws when the lookup fails.
 */
async function lookupTrackedInvoice(paymentHash) {
    if (useNwc()) {
        const invoice = await nwc.lookupInvoice(paymentHash);
        return { settled: invoice.state === 'SETTLED', amountSats: invoice.amountSats };
    }
    const hashBase64 = Buffer.from(paymentHash, 'hex').toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_');
    const lndInvoice = await lndRequest(`/v2/invoices/lookup?payment_hash=${hashBase64}`);
    return {
        settled: lndInvoice.state === 'SETTLED',
        amountSats: parseInt(lndInvoice.amt_paid_sat || lndInvoice.value || '0')
    };
}

/**
 * Check ALL unpaid Lightning invoices (cached + custom-amount from DB) for settlement.
 * This catches both the zero-amount donation invoice AND custom-amount invoices
 * generated via the "Generate" button on the donation page.
 */
async function checkLightningDeposits() {
    try {
        // Get ALL unpaid Lightning invoices from DB
        let unpaidInvoices = db.getUnpaidLightningInvoices();
        if (useNwc()) {
            // Invoices from an old LND node are not in this wallet, and old ones cannot be open any more.
            const cutoff = Date.now() - NWC_INVOICE_LOOKBACK_MS;
            unpaidInvoices = unpaidInvoices.filter(row => {
                const created = Date.parse(String(row.created_at || '').replace(' ', 'T') + 'Z');
                return Number.isFinite(created) && created >= cutoff;
            });
        }
        
        for (const dbInvoice of unpaidInvoices) {
            if (!dbInvoice.payment_hash) continue;
            
            try {
                const looked = await lookupTrackedInvoice(dbInvoice.payment_hash);
                
                if (looked.settled) {
                    const amountSats = looked.amountSats;
                    console.log(`⚡ Lightning deposit detected: ${amountSats} sats (invoice ${dbInvoice.payment_hash.substring(0, 12)}...)`);
                    
                    // Mark received and add to the fund in one step; false if already counted
                    const credit = db.creditDeposit(dbInvoice.id, amountSats);
                    if (credit.credited && amountSats > 0) {
                        console.log(`🎯 Raffle fund updated: +${amountSats} = ${credit.fundSats} sats`);
                    }
                    
                    // If this was the cached zero-amount invoice, rotate it
                    if (credit.credited && dbInvoice.payment_hash === depositCache.lightningPaymentHash) {
                        await createDonationInvoice(0);
                    }
                }
            } catch (err) {
                // Skip individual invoice lookup errors (e.g., invoice not found)
                continue;
            }
        }
    } catch (err) {
        console.warn('⚠️  Error checking Lightning deposits:', err.message);
    }
}

/**
 * Poll for deposits (called on interval — fallback for missed subscription events)
 */
let depositCheckRunning = false;
async function checkForDeposits() {
    // One poll at a time: a slow wallet must not stack up overlapping polls.
    // (Crediting is also exactly-once in the database, this just avoids wasted calls.)
    if (depositCheckRunning) return;
    depositCheckRunning = true;
    try {
        await checkOnChainDeposits();
        await checkLightningDeposits();
        depositCache.lastChecked = Date.now();
    } finally {
        depositCheckRunning = false;
    }
}

/**
 * Handle a settled invoice event (from subscription or polling).
 * Credits the raffle fund and rotates the cached invoice if needed.
 */
async function handleSettledInvoice(settledInvoice) {
    const paymentHash = Buffer.from(settledInvoice.r_hash, 'base64').toString('hex');
    const amountSats = parseInt(settledInvoice.amt_paid_sat || settledInvoice.value || '0');
    
    // Check if this invoice is one we're tracking
    const dbInvoice = db.getDepositAddressByPaymentHash(paymentHash);
    if (!dbInvoice) return; // Not our tracked invoice
    if (dbInvoice.received_at) return; // Already credited
    
    console.log(`⚡ INSTANT: Lightning deposit detected: ${amountSats} sats (invoice ${paymentHash.substring(0, 12)}...)`);
    
    // Mark received and add to the fund in one step; false if already counted
    const credit = db.creditDeposit(dbInvoice.id, amountSats);
    if (!credit.credited) return;
    if (amountSats > 0) {
        console.log(`🎯 Raffle fund updated: +${amountSats} = ${credit.fundSats} sats`);
    }
    
    // If this was the cached zero-amount invoice, rotate it
    if (paymentHash === depositCache.lightningPaymentHash) {
        await createDonationInvoice(0);
    }
}

// Retry state for subscription backoff
let invoiceSubRetries = 0;
let txSubRetries = 0;

/**
 * Calculate exponential backoff delay: 30s, 60s, 120s, ... capped at 5 minutes
 */
function backoffDelay(retries) {
    return Math.min(30000 * Math.pow(2, retries), 5 * 60 * 1000);
}

/**
 * Subscribe to LND invoice updates via streaming REST API.
 * This gives us instant notification when any invoice is settled.
 * Auto-reconnects on disconnection with exponential backoff.
 */
async function subscribeToInvoices() {
    if (useNwc()) return; // NWC mode polls every minute instead
    if (!LND_REST_URL || !LND_MACAROON) return;
    
    // Try v1 endpoint first (wider compatibility), then v2
    const endpoints = ['/v1/invoices/subscribe', '/v2/invoices/subscribe'];
    let response = null;
    
    for (const endpoint of endpoints) {
        const url = `${LND_REST_URL}${endpoint}`;
        console.log(`⚡ Trying invoice subscription: ${endpoint}...`);
        
        try {
            response = await fetch(url, {
                headers: {
                    'Grpc-Metadata-macaroon': LND_MACAROON,
                    'Content-Type': 'application/json'
                },
                signal: AbortSignal.timeout(15000)
            });
            
            if (response.ok) {
                console.log(`⚡ Connected to LND invoice stream via ${endpoint}`);
                invoiceSubRetries = 0; // Reset backoff on successful connection
                break;
            } else {
                console.warn(`⚠️  ${endpoint} returned ${response.status}`);
                response = null;
            }
        } catch (e) {
            console.warn(`⚠️  ${endpoint} error: ${e.message}`);
            response = null;
        }
    }
    
    if (!response) {
        const delay = backoffDelay(invoiceSubRetries);
        invoiceSubRetries++;
        console.warn(`⚠️  Invoice subscription failed. Retrying in ${Math.round(delay/1000)}s...`);
        setTimeout(() => subscribeToInvoices(), delay);
        return;
    }
    
    try {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                console.warn('⚡ Invoice subscription stream ended');
                break;
            }
            
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                try {
                    const event = JSON.parse(trimmed);
                    const invoice = event.result || event;
                    if (invoice.state === 'SETTLED') {
                        await handleSettledInvoice(invoice);
                    }
                } catch (parseErr) { /* skip partial JSON */ }
            }
        }
    } catch (err) {
        console.warn('⚠️  Invoice subscription stream error:', err.message);
    }
    
    // Stream disconnected — reconnect with backoff
    const delay = backoffDelay(invoiceSubRetries);
    invoiceSubRetries++;
    console.log(`⚡ Reconnecting invoice subscription in ${Math.round(delay/1000)}s...`);
    setTimeout(() => subscribeToInvoices(), delay);
}

/**
 * Subscribe to on-chain transaction updates via LND streaming REST API.
 * Detects on-chain deposits as soon as LND sees them (even unconfirmed).
 * Auto-reconnects on disconnection with exponential backoff.
 */
async function subscribeToTransactions() {
    if (useNwc()) return; // NWC mode watches the static address through mempool.space
    if (!LND_REST_URL || !LND_MACAROON) return;
    
    const url = `${LND_REST_URL}/v1/transactions/subscribe`;
    console.log('💰 Subscribing to LND on-chain transaction stream...');
    
    let response;
    try {
        response = await fetch(url, {
            headers: {
                'Grpc-Metadata-macaroon': LND_MACAROON,
                'Content-Type': 'application/json'
            },
            signal: AbortSignal.timeout(15000)
        });
        
        if (!response.ok) {
            console.warn(`⚠️  Transaction subscribe returned ${response.status}. Falling back to polling only.`);
            return; // Don't retry on 404/permanent errors
        }
    } catch (err) {
        const delay = backoffDelay(txSubRetries);
        txSubRetries++;
        console.warn(`⚠️  Transaction subscribe connection error: ${err.message}. Retrying in ${Math.round(delay/1000)}s...`);
        setTimeout(() => subscribeToTransactions(), delay);
        return;
    }
    
    console.log('💰 Connected to LND on-chain transaction stream');
    txSubRetries = 0; // Reset backoff on successful connection
    
    try {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                console.warn('💰 Transaction subscription stream ended');
                break;
            }
            
            buffer += decoder.decode(value, { stream: true });
            
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                
                try {
                    const event = JSON.parse(trimmed);
                    const tx = event.result || event;
                    
                    // The stream reports a transaction when it appears and again when it
                    // confirms. Only the confirmed event (or the poll) credits it.
                    const amountSats = incomingSatsToAddress(tx, depositCache.onchainAddress);
                    if (amountSats > 0) {
                        const dbAddr = db.getDepositAddressByAddress(depositCache.onchainAddress);
                        if (dbAddr && !dbAddr.received_at) {
                            console.log(`💰 On-chain deposit confirmed: ${amountSats} sats to ${depositCache.onchainAddress}`);
                            const credit = db.creditDeposit(dbAddr.id, amountSats);
                            if (credit.credited) {
                                console.log(`🎯 Raffle fund updated: +${amountSats} = ${credit.fundSats} sats`);
                                // Generate new address
                                await generateOnChainAddress();
                            }
                        }
                    }
                } catch (parseErr) {
                    // Partial JSON or non-JSON line — skip
                }
            }
        }
    } catch (err) {
        console.warn('⚠️  Transaction subscription error:', err.message);
    }
    
    // Stream disconnected — reconnect with backoff
    const delay = backoffDelay(txSubRetries);
    txSubRetries++;
    console.log(`💰 Reconnecting transaction subscription in ${Math.round(delay/1000)}s...`);
    setTimeout(() => subscribeToTransactions(), delay);
}

/**
 * Initialize deposit cache on startup.
 * Loads cached deposit info from DB, then tries LND.
 * Always starts subscriptions regardless of LND availability —
 * they retry with exponential backoff independently.
 */
async function warmDepositCache() {
    try {
        await getDepositInfo();
        console.log(`✅ Deposit cache warmed - On-chain: ${depositCache.onchainAddress?.substring(0, 12)}... | Lightning: ready`);
    } catch (err) {
        console.warn('⚠️  Failed to warm deposit cache (LND may be down):', err.message);
        // Still try to load from DB even if LND is unreachable
        try {
            const onchain = db.getActiveDepositAddress('onchain');
            const lightning = db.getActiveDepositAddress('lightning');
            if (onchain) depositCache.onchainAddress = onchain.address;
            if (lightning) {
                depositCache.lightningInvoice = lightning.invoice;
                depositCache.lightningPaymentHash = lightning.payment_hash;
            }
            if (depositCache.onchainAddress || depositCache.lightningInvoice) {
                console.log('📦 Loaded deposit info from DB cache (LND offline)');
            }
        } catch (dbErr) {
            console.warn('⚠️  DB deposit cache load also failed:', dbErr.message);
        }
    }
    
    // Always start real-time subscriptions (non-blocking, retry with backoff)
    subscribeToInvoices();
    subscribeToTransactions();
}

module.exports = {
    backend,
    getNodeInfo,
    getWalletBalance,
    getChannelBalance,
    decodePayReq,
    payInvoice,
    resolveLightningAddress,
    requestInvoice,
    assertInvoiceMatches,
    incomingSatsToAddress,
    listConfirmedTxs,
    checkStaticOnchainDeposits,
    payLightningAddress,
    isConfigured,
    getSiteAvailableSats,
    assertWithinBudget,
    
    // Deposit management
    generateOnChainAddress,
    createDonationInvoice,
    getDepositInfo,
    getDepositInfoCached,
    refreshDepositInfoIfNeeded,
    checkForDeposits,
    warmDepositCache
};
