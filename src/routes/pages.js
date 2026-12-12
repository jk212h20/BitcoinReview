/**
 * Page routes for frontend views
 */

const express = require('express');
const router = express.Router();

const { bech32 } = require('bech32');
const db = require('../services/database');
const bitcoin = require('../services/bitcoin');
const raffleService = require('../services/raffle');
const btcmap = require('../services/btcmap');
const lightning = require('../services/lightning');
const auth = require('../services/auth');
const sponsors = require('../../sponsors.config');
const seo = require('../services/seo');
const allLocations = require('../../locations.config');

const HOME_TITLE = 'Bitcoin Reviews Raffle: Review Roatan, Win Bitcoin';
const payoutMode = require('../services/payout-mode');

/**
 * Encode a URL as an LNURL (bech32-encoded, uppercase)
 */
function encodeLnurl(url) {
    const words = bech32.toWords(Buffer.from(url, 'utf8'));
    return bech32.encode('lnurl', words, 2000).toUpperCase();
}

/**
 * GET /
 * Landing page
 */
// Crawler files
router.get('/robots.txt', (req, res) => {
    res.type('text/plain').send(seo.robotsTxt());
});

router.get('/sitemap.xml', (req, res) => {
    res.type('application/xml').send(seo.sitemapXml(allLocations.filter(l => l.enabled !== false)));
});

// Browsers ask for /favicon.ico by default
router.get('/favicon.ico', (req, res) => {
    res.redirect(301, '/favicon-32.png');
});

router.get('/', async (req, res) => {
    try {
        const raffleInfo = await bitcoin.getRaffleInfo();
        const userCount = db.getUserCount();
        const ticketCount = db.countValidTicketsForBlock(raffleInfo.nextRaffleBlock);
        const latestRaffle = db.getLatestRaffle();
        const totalRaffles = db.getRaffleCount();
        
        // Use cached deposit info (instant, no LND API call)
        const depositInfo = lightning.getDepositInfoCached();
        const totalDonations = db.getTotalDonationsReceived();

        // Get most-recently-reviewed merchant for homepage spotlight
        const recentlyReviewedMerchant = db.getMostRecentlyReviewedMerchant();
        
        res.render('index', {
            title: HOME_TITLE,
            raffleInfo,
            userCount,
            ticketCount,
            latestRaffle,
            totalRaffles,
            recentlyReviewedMerchant,
            sponsors,
            drawEstimateIso: raffleInfo ? new Date(Date.now() + raffleInfo.blocksUntilNext * 10 * 60 * 1000).toISOString() : null,
            onchainAddress: depositInfo.onchainAddress,
            lightningInvoice: depositInfo.lightningInvoice,
            totalDonationsSats: totalDonations,
            donationAddress: depositInfo.onchainAddress || process.env.DONATION_ADDRESS || 'Not configured'
        });
    } catch (error) {
        console.error('Landing page error:', error);
        res.render('index', {
            title: HOME_TITLE,
            error: 'Failed to load raffle info',
            raffleInfo: null,
            userCount: 0,
            ticketCount: 0,
            latestRaffle: null,
            totalRaffles: 0,
            recentlyReviewedMerchant: null,
            sponsors,
            drawEstimateIso: null,
            onchainAddress: null,
            lightningInvoice: null,
            totalDonationsSats: 0,
            donationAddress: process.env.DONATION_ADDRESS || 'Not configured'
        });
    }
});

/**
 * GET /submit
 * Unified submission page (review link + optional email/lnurl)
 */
router.get('/submit', async (req, res) => {
    try {
        const raffleInfo = await bitcoin.getRaffleInfo();
        
        // Use cached deposit info (instant, no LND API call)
        const depositInfo = lightning.getDepositInfoCached();

        // Load merchant list for the searchable dropdown
        let merchants = [];
        try {
            merchants = await btcmap.getMerchantList();
        } catch (err) {
            console.warn('Could not load merchants for submit page:', err.message);
        }
        
        res.render('submit', {
            title: 'Submit a Review, Enter the Raffle | Bitcoin Reviews Raffle',
            raffleInfo,
            merchants,
            donationAddress: depositInfo.onchainAddress || process.env.DONATION_ADDRESS || 'Not configured'
        });
    } catch (error) {
        console.error('Submit page error:', error);
        res.render('submit', {
            title: 'Submit a Review, Enter the Raffle | Bitcoin Reviews Raffle',
            error: 'Failed to load page data',
            merchants: [],
            donationAddress: process.env.DONATION_ADDRESS || 'Not configured'
        });
    }
});

/**
 * GET /merchants
 * Merchant list page
 */
router.get('/merchants', async (req, res) => {
    try {
        const merchants = await btcmap.getMerchantList();

        // Use cached deposit info (instant, no LND API call)
        const depositInfo = lightning.getDepositInfoCached();

        // Get approved tickets with merchant names to find recently-reviewed merchants
        const approvedTickets = db.getApprovedPublicTickets();

        // Build a map of merchantName -> most recent submitted_at
        const lastReviewedMap = {};
        for (const t of approvedTickets) {
            if (!t.merchant_name) continue;
            const name = t.merchant_name.trim();
            if (!lastReviewedMap[name] || t.submitted_at > lastReviewedMap[name]) {
                lastReviewedMap[name] = t.submitted_at;
            }
        }

        // Annotate merchants and sort: reviewed first (most recent), then unreviewed
        const annotated = merchants.map(m => ({
            ...m,
            lastReviewed: lastReviewedMap[m.name] || null
        }));
        annotated.sort((a, b) => {
            if (a.lastReviewed && b.lastReviewed) return b.lastReviewed.localeCompare(a.lastReviewed);
            if (a.lastReviewed) return -1;
            if (b.lastReviewed) return 1;
            return a.name.localeCompare(b.name);
        });

        res.render('merchants', {
            title: 'Bitcoin Merchants on Roatan | Bitcoin Reviews Raffle',
            merchants: annotated,
            donationAddress: depositInfo.onchainAddress || process.env.DONATION_ADDRESS || 'Not configured'
        });
    } catch (error) {
        console.error('Merchants page error:', error);
        res.render('merchants', {
            title: 'Bitcoin Merchants on Roatan | Bitcoin Reviews Raffle',
            error: 'Failed to load merchants',
            merchants: [],
            donationAddress: process.env.DONATION_ADDRESS || 'Not configured'
        });
    }
});

/**
 * GET /opt-out/:token
 * Opt-out page
 */
router.get('/opt-out/:token', (req, res) => {
    const { token } = req.params;
    
    const user = db.findUserByOptOutToken(token);
    
    if (!user) {
        return res.render('opt-out', {
            title: 'Opt Out | Bitcoin Reviews Raffle',
            error: 'Invalid or expired opt-out link'
        });
    }
    
    if (!user.is_active) {
        return res.render('opt-out', {
            title: 'Opt Out | Bitcoin Reviews Raffle',
            message: 'You have already been removed from the raffle.'
        });
    }
    
    // Deactivate user
    db.deactivateUser(token);
    
    res.render('opt-out', {
        title: 'Opt Out | Bitcoin Reviews Raffle',
        message: 'You have been successfully removed from the Reviews Raffle. Sorry to see you go!'
    });
});

/**
 * GET /reviews
 * Public reviews page - shows only approved reviews, featured first
 */
router.get('/reviews', (req, res) => {
    try {
        const reviews = db.getApprovedPublicTickets();
        const featuredReviews = reviews.filter(r => r.is_featured);
        const regularReviews = reviews.filter(r => !r.is_featured);

        // Use cached deposit info (instant, no LND API call)
        const depositInfo = lightning.getDepositInfoCached();
        
        res.render('reviews', {
            title: 'Bitcoin Merchant Reviews | Bitcoin Reviews Raffle',
            reviews,
            featuredReviews,
            regularReviews,
            donationAddress: depositInfo.onchainAddress || process.env.DONATION_ADDRESS || 'Not configured'
        });
    } catch (error) {
        console.error('Reviews page error:', error);
        res.render('reviews', {
            title: 'Bitcoin Merchant Reviews | Bitcoin Reviews Raffle',
            error: 'Failed to load reviews',
            reviews: [],
            featuredReviews: [],
            regularReviews: [],
            donationAddress: process.env.DONATION_ADDRESS || 'Not configured'
        });
    }
});

/**
 * GET /raffles
 * Public raffle history page — transparent, verifiable results
 */
router.get('/raffles', (req, res) => {
    try {
        const raffles = db.getAllRaffles();

        // Use cached deposit info (instant, no LND API call)
        const depositInfo = lightning.getDepositInfoCached();
        
        res.render('raffles', {
            title: 'Raffle Results and Winners | Bitcoin Reviews Raffle',
            raffles,
            donationAddress: depositInfo.onchainAddress || process.env.DONATION_ADDRESS || 'Not configured'
        });
    } catch (error) {
        console.error('Raffles page error:', error);
        res.render('raffles', {
            title: 'Raffle Results and Winners | Bitcoin Reviews Raffle',
            error: 'Failed to load raffle history',
            raffles: [],
            donationAddress: process.env.DONATION_ADDRESS || 'Not configured'
        });
    }
});

/**
 * GET /how-it-works
 * How it works page
 */
router.get('/how-it-works', async (req, res) => {
    try {
        const raffleInfo = await bitcoin.getRaffleInfo();

        // Use cached deposit info (instant, no LND API call)
        const depositInfo = lightning.getDepositInfoCached();
        
        res.render('how-it-works', {
            title: 'How the Bitcoin Reviews Raffle Works',
            raffleInfo,
            donationAddress: depositInfo.onchainAddress || process.env.DONATION_ADDRESS || 'Not configured'
        });
    } catch (error) {
        res.render('how-it-works', {
            title: 'How the Bitcoin Reviews Raffle Works',
            donationAddress: process.env.DONATION_ADDRESS || 'Not configured'
        });
    }
});

/**
 * GET /claim/:token
 * Claim page — winner sees QR code to withdraw prize via LNURL-withdraw
 */
router.get('/claim/:token', (req, res) => {
    // The URL is a bearer credential: never cache it, never leak it via Referer.
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    try {
        const { token } = req.params;
        const raffle = db.findRaffleByClaimToken(token);
        
        if (!raffle) {
            return res.status(404).render('claim', {
                title: 'Claim Prize - Reviews Raffle',
                error: 'Invalid or unknown claim link',
                raffle: null,
                lnurlEncoded: null
            });
        }
        
        // Check expiry
        // A winner who already asked for a manual payout must not be expired out of it.
        if (raffle.claim_status === 'pending' && !raffle.manual_payout_requested_at
            && raffle.claim_expires_at && new Date(raffle.claim_expires_at) < new Date()) {
            db.markRaffleClaimExpired(raffle.id);
            raffle.claim_status = 'expired';
        }
        
        // Generate LNURL-withdraw encoded string for QR code
        const baseUrl = process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
        const withdrawUrl = `${baseUrl}/api/lnurl/withdraw/${token}`;
        const lnurlEncoded = encodeLnurl(withdrawUrl);
        
        res.render('claim', {
            title: 'Claim Your Prize - Reviews Raffle',
            raffle,
            lnurlEncoded,
            payoutMode: payoutMode.getPayoutMode(),
            error: null
        });
    } catch (error) {
        console.error('Claim page error:', error);
        res.render('claim', {
            title: 'Claim Prize - Reviews Raffle',
            error: 'Something went wrong loading this page',
            raffle: null,
            lnurlEncoded: null
        });
    }
});

/**
 * GET /admin/review/:id
 * Quick-review page for a single ticket (used by Telegram "View" link)
 * Auth sources accepted (in order):
 *   1. Valid admin session cookie (HttpOnly signed)
 *   2. TELEGRAM_APPROVE_TOKEN via ?token= (legacy Telegram links)
 *   3. Raw password via ?password= (back-compat; establishes a cookie session
 *      then redirects to a clean URL without the query string).
 */
router.get('/admin/review/:id', (req, res) => {
    const { id } = req.params;
    const password = req.query.password;
    const token = req.query.token;

    const hasCookie = auth.hasValidSession(req);
    const isTokenAuth = !!(process.env.TELEGRAM_APPROVE_TOKEN
        && (token === process.env.TELEGRAM_APPROVE_TOKEN || password === process.env.TELEGRAM_APPROVE_TOKEN));
    const isPasswordAuth = !!(password && auth.verifyPassword(password, db));

    // Establish a session on password auth, then redirect to strip the query.
    if (isPasswordAuth && !hasCookie) {
        auth.setSessionCookie(res, req);
        return res.redirect(303, `/admin/review/${encodeURIComponent(id)}`);
    }

    const isAdmin = hasCookie || isPasswordAuth;

    if (!isAdmin && !isTokenAuth) {
        return res.render('admin-login', {
            title: 'Admin Login - Reviews Raffle',
            next: `/admin/review/${encodeURIComponent(id)}`
        });
    }

    try {
        const ticket = db.getTicketById(parseInt(id));

        if (!ticket) {
            return res.status(404).render('404', { title: 'Not Found' });
        }

        // No password is embedded anymore — admin-authed fetches use the cookie.
        res.render('admin-review', {
            title: `Review #${id} - Admin`,
            ticket,
            approveToken: isTokenAuth ? (process.env.TELEGRAM_APPROVE_TOKEN || token || '') : '',
            isAdminAuth: isAdmin,
            baseUrl: process.env.BASE_URL || ''
        });
    } catch (error) {
        console.error('Admin review page error:', error);
        res.status(500).render('error', { title: 'Error', error: 'Failed to load review' });
    }
});

/**
 * GET /admin
 * Admin dashboard page.
 *
 * Auth: prefers a valid session cookie. Falls back to ?password= (legacy),
 * and when valid we upgrade to a cookie + redirect to a clean URL so the
 * password never sits in the address bar (or browser history).
 */
router.get('/admin', async (req, res) => {
    const hasCookie = auth.hasValidSession(req);
    const queryPassword = req.query.password;

    // Legacy: someone landed on /admin?password=... — establish a session and
    // redirect to a clean URL so the password is stripped.
    if (!hasCookie && queryPassword && auth.verifyPassword(queryPassword, db)) {
        auth.setSessionCookie(res, req);
        return res.redirect(303, '/admin');
    }

    if (!hasCookie) {
        return res.render('admin-login', {
            title: 'Admin Login - Reviews Raffle',
            next: '/admin'
        });
    }

    try {
        const users = db.getAllUsers();
        const tickets = db.getAllTickets();
        const pendingTickets = db.getPendingTickets();
        const raffles = db.getAllRaffles();
        const raffleInfo = await bitcoin.getRaffleInfo();
        const realRafflePreview = await raffleService.getRealRafflePreview();

        // Sliding refresh
        auth.setSessionCookie(res, req);

        res.render('admin', {
            title: 'Admin Dashboard - Reviews Raffle',
            users,
            tickets,
            pendingTickets,
            raffles,
            raffleInfo,
            realRafflePreview
        });
    } catch (error) {
        console.error('Admin page error:', error);
        res.render('admin', {
            title: 'Admin Dashboard - Reviews Raffle',
            error: 'Failed to load admin data'
        });
    }
});

module.exports = router;
