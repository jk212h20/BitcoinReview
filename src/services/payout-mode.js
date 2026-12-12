/**
 * Payout mode.
 *
 *   PAYOUT_MODE=auto    (default) winners claim through an LNURL-withdraw link
 *                       and the site pays them from the connected wallet.
 *   PAYOUT_MODE=manual  the site never sends money. A winner leaves a Lightning
 *                       address on the claim page, the admin is alerted, pays
 *                       from their own wallet and presses "Mark paid".
 *
 * Any value other than "auto" is treated as manual: a typo must never turn
 * automatic spending on.
 */

function getPayoutMode() {
    const raw = (process.env.PAYOUT_MODE || 'auto').trim().toLowerCase();
    if (raw === 'auto') return 'auto';
    if (raw !== 'manual') {
        console.warn(`⚠️  PAYOUT_MODE="${raw}" is not "auto" or "manual": using manual (no automatic payments).`);
    }
    return 'manual';
}

function isManualPayout() {
    return getPayoutMode() === 'manual';
}

/** Lightning address syntax: name, an at sign, then a domain; lowercase, no spaces. Not a network check. */
const LIGHTNING_ADDRESS_RE = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;

function normalizeLightningAddress(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim().toLowerCase().replace(/^lightning:/, '');
    if (v.length > 128 || !LIGHTNING_ADDRESS_RE.test(v)) return null;
    return v;
}

module.exports = { getPayoutMode, isManualPayout, normalizeLightningAddress };
