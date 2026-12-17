/**
 * Reviews Raffle - Main Application
 * Build: 2026-02-22a
 */

require('dotenv').config();

const express = require('express');
const path = require('path');
const compression = require('compression');
const rateLimit = require('express-rate-limit');

// Import services
const db = require('./services/database');
const email = require('./services/email');
const anthropic = require('./services/anthropic');
const bitcoin = require('./services/bitcoin');
const btcmap = require('./services/btcmap');
const lightning = require('./services/lightning');
const adminAlerts = require('./services/admin-alerts');
const raffleService = require('./services/raffle');

// Import routes
const apiRoutes = require('./routes/api');
const adminRoutes = require('./routes/admin');
const pageRoutes = require('./routes/pages');
const locationRoutes = require('./routes/location');
const allLocationConfigs = require('../locations.config');
const locations = allLocationConfigs.filter(loc => loc.enabled !== false);

// Initialize Express app
const app = express();
const PORT = process.env.PORT || 3000;

// Trust the first proxy (Railway) so req.protocol, req.ip, and Secure cookies
// work correctly when TLS is terminated upstream.
app.set('trust proxy', 1);

// Middleware
app.use(compression());  // gzip all responses — ~70% smaller HTML/CSS/JS
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '../public'), {
    maxAge: '7d',          // Cache static assets (styles.css) for 7 days
    etag: true,            // Enable ETag for conditional requests
    lastModified: true
}));

// View engine setup
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('view cache', true);  // Cache compiled EJS templates in production

// Rate limiting for PUBLIC API endpoints.
//
// Admin routes are gated by session/password auth (see services/auth.js) so
// they are intentionally exempt — otherwise an authenticated admin gets
// locked out by their own dashboard.
//
// Read-only polled endpoints (raffle-fund badge, claim status) are also
// exempt because they're called by long-lived pages on a timer. Even with
// smart polling (60s active, paused when tab hidden) a busy NAT'd IP with
// several visitors could otherwise share a tight budget. These endpoints
// hit only in-memory cache or a single SQLite read — they're cheap.
//
// What's left under the limiter: write endpoints (/api/submit,
// /api/generate-invoice, etc.) — exactly the surface
// where abuse actually hurts.
const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 300,                 // raised from 100; see comment above
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
    skip: (req) => {
        if (req.path.startsWith('/admin')) return true;
        // Read-only polled endpoints
        if (req.path === '/raffle-fund') return true;
        if (req.path.startsWith('/claim/') && req.path.endsWith('/status')) return true;
        // Health check endpoints (Railway's healthchecker, etc.)
        if (req.path === '/health') return true;
        return false;
    }
});

const registrationLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many registration attempts, please try again later.' }
});

// Apply rate limiting
app.use('/api', apiLimiter);
app.use('/api/register', registrationLimiter);

// SEO helper for the shared <head> partial (src/views/seo-head.ejs)
app.locals.seo = require('./services/seo');

// Escaping helpers (esc, safeUrl, attrUrl, jsonForScript) for every view
Object.assign(app.locals, require('./services/html-escape').locals);

// Inject default location + allLocations into res.locals for all page renders
const defaultLocation = locations.find(l => l.isDefault) || locations[0];
app.use((req, res, next) => {
    res.locals.location = res.locals.location || defaultLocation;
    res.locals.allLocations = locations;
    res.locals.canonicalPath = req.path;

    // Public contact info (admin-configurable via /admin settings panel)
    try {
        const rawTg = (db.getSetting('contact_telegram') || '').trim();
        const rawMail = (db.getSetting('contact_email') || '').trim();
        const rawWa = (db.getSetting('contact_whatsapp') || '').trim();

        // Telegram normalization: accept @handle, handle, or full t.me URL
        let tgUrl = '';
        let tgLabel = '';
        if (rawTg) {
            if (/^https?:\/\//i.test(rawTg)) {
                tgUrl = rawTg;
                const m = rawTg.match(/(?:t\.me|telegram\.me)\/([^\/?#]+)/i);
                tgLabel = m ? '@' + m[1] : rawTg;
            } else {
                const handle = rawTg.replace(/^@+/, '');
                tgUrl = 'https://t.me/' + handle;
                tgLabel = '@' + handle;
            }
        }

        // WhatsApp normalization: accept any phone format with or without +,
        // spaces, dashes, parens. wa.me requires digits only (with country code,
        // no leading +). The displayed label keeps a leading + for clarity.
        let waUrl = '';
        let waLabel = '';
        if (rawWa) {
            const digits = rawWa.replace(/\D+/g, '');
            if (digits.length >= 7) {
                waUrl = 'https://wa.me/' + digits;
                waLabel = '+' + digits;
            }
        }

        res.locals.contact = {
            telegramUrl: tgUrl,
            telegramLabel: tgLabel,
            email: rawMail,
            whatsappUrl: waUrl,
            whatsappLabel: waLabel,
            hasAny: !!(tgUrl || rawMail || waUrl)
        };
    } catch (e) {
        res.locals.contact = {
            telegramUrl: '', telegramLabel: '',
            email: '',
            whatsappUrl: '', whatsappLabel: '',
            hasAny: false
        };
    }

    next();
});

// Routes
app.use('/api', apiRoutes);
app.use('/api/admin', adminRoutes);
app.use('/', locationRoutes);  // /:slug/* location mini-sites (before pageRoutes)
app.use('/', pageRoutes);      // / root pages (default location)

// Error handling middleware
app.use((err, req, res, next) => {
    console.error('Error:', err);
    
    if (req.path.startsWith('/api')) {
        return res.status(500).json({ error: 'Internal server error' });
    }
    
    res.status(500).render('error', {
        title: 'Error - Reviews Raffle',
        error: 'Something went wrong. Please try again.'
    });
});

// 404 handler
app.use((req, res) => {
    if (req.path.startsWith('/api')) {
        return res.status(404).json({ error: 'Not found' });
    }
    
    res.status(404).render('404', {
        title: 'Page Not Found | Bitcoin Reviews Raffle',
        noindex: true
    });
});

// Initialize services and start server
async function startServer() {
    console.log('🚀 Starting Reviews Raffle...');
    
    await db.initializeDatabase();
    require('./services/auth').applyPasswordReset(db);
    email.initializeEmail();
    anthropic.initializeAnthropic();
    
    // Pre-warm deposit address cache + start real-time LND subscriptions
    // Non-blocking: don't let LND issues prevent server from starting
    lightning.warmDepositCache().catch(err => {
        console.warn('⚠️  Failed to warm deposit cache:', err.message);
    });
    
    // Fast poll for deposits every 60s (fallback for subscription streams)
    // Also refreshes deposit info cache (invoice expiry) every 5 min in background
    setInterval(async () => {
        try {
            await lightning.checkForDeposits();
            await lightning.refreshDepositInfoIfNeeded();
        } catch (err) {
            console.warn('Payment poll error:', err.message);
        }
    }, 60 * 1000);

    // Raffle events + retry of undelivered admin email alerts every 5 minutes
    setInterval(async () => {
        try {
            await adminAlerts.retryQueued();
        } catch (err) {
            console.warn('Admin alert retry error:', err.message);
        }

        // Raffle watcher: check for 144-block warning + block mined event
        try {
            await checkRaffleEvents();
        } catch (err) {
            console.warn('Raffle watcher error:', err.message);
        }
    }, 5 * 60 * 1000);

    // Run raffle watcher once on startup too (catches up if server was down)
    setTimeout(async () => {
        try { await adminAlerts.retryQueued(); } catch (e) { console.warn('Startup admin alert retry error:', e.message); }
        try { await checkRaffleEvents(); } catch (e) { console.warn('Startup raffle check error:', e.message); }
    }, 15 * 1000); // 15s after startup (caches warm in the background by then)
    
    // Start accepting requests now (Railway's healthcheck hits /api/health).
    // Remote cache warm-ups below must never delay this.
    app.listen(PORT, () => {
        console.log(`✅ Server running on http://localhost:${PORT}`);
        console.log(`📊 Admin dashboard: http://localhost:${PORT}/admin`);
    });

    warmRemoteCaches();
}

/**
 * Pre-warm caches that depend on external APIs. Runs in the background after
 * the server is listening; every failure is caught and logged. Until a cache
 * is warm, requests simply fetch on demand (all upstream calls have timeouts).
 */
function warmRemoteCaches() {
    (async () => {
        try {
            await bitcoin.warmCache();
            const info = await bitcoin.getRaffleInfo();
            console.log(`⛏️  Block height: ${info.currentHeight} | Next raffle: ${info.nextRaffleBlock}`);
        } catch (err) {
            console.warn('⚠️  Failed to pre-warm raffle cache:', err.message);
        }
    })().catch(() => {});

    // BTCMap merchant cache so /submit and /merchants load instantly
    (async () => {
        try {
            const merchants = await btcmap.getMerchantList();
            console.log(`🗺️  BTCMap cache warmed: ${merchants.length} merchants`);
        } catch (err) {
            console.warn('⚠️  Failed to warm BTCMap cache:', err.message);
        }
    })().catch(() => {});
}

/**
 * Raffle watcher — runs every 5 minutes.
 * Checks for two events:
 *   1. 144-block warning (fires once per raffle cycle)
 *   2. Raffle block mined (fires once; auto-runs raffle if enabled)
 */
async function checkRaffleEvents() {
    let info;
    try {
        info = await bitcoin.getRaffleInfo();
    } catch (e) {
        console.warn('Raffle watcher: could not fetch block info:', e.message);
        return;
    }

    const { nextRaffleBlock, blocksUntilNext, currentHeight } = info;
    const approvedTickets = db.countValidTicketsForBlock(nextRaffleBlock);

    // ── 1. 144-block warning (send once per raffle cycle) ──────────────────
    const warningAlreadySentBlock = parseInt(db.getSetting('raffle_warning_sent_block') || '0', 10);
    if (
        blocksUntilNext <= 144 &&
        blocksUntilNext > 0 &&
        warningAlreadySentBlock !== nextRaffleBlock
    ) {
        console.log(`⏰ Raffle warning: ~${blocksUntilNext} blocks until block #${nextRaffleBlock}`);
        db.setSetting('raffle_warning_sent_block', String(nextRaffleBlock));
        await adminAlerts.notify('warning', {
            block: nextRaffleBlock,
            tickets: approvedTickets,
            auto: db.getSetting('raffle_auto_trigger') === 'true'
        });
    }

    // ── 2. Latest mined raffle block: draw it (auto mode) or alert the admin ──
    // At the exact difficulty-adjustment block, getNextRaffleBlock() advances to the
    // following cycle, so the due raffle is the latest mined adjustment block.
    // Auto mode is the default (the site promises an automatic draw); the admin can
    // switch to manual with raffle_commit_mode=manual, in which case an alert is sent.
    let outcome;
    try {
        outcome = await raffleService.autoDrawIfDue();
    } catch (err) {
        const failedBlock = bitcoin.getCurrentRaffleBlock(currentHeight);
        await adminAlerts.notify('draw-error', { block: failedBlock });
        throw err;
    }

    if (outcome.action === 'committed') {
        db.setSetting('raffle_block_notified', String(outcome.block));
    } else if (outcome.action === 'manual_due') {
        await adminAlerts.notify('manual-due', { block: outcome.block, tickets: outcome.tickets });
    } else if (outcome.action === 'no_prize') {
        await adminAlerts.notify('no-prize', { block: outcome.block, tickets: outcome.tickets });
    }

    // ── 3. Periods that ended without a draw but still hold approved tickets ──
    // These are never drawn automatically (each draw spends half of the pool);
    // the admin decides. One alert per period.
    const latestBlock = bitcoin.getCurrentRaffleBlock(currentHeight);
    const missed = (await raffleService.getMissedPeriods()).filter(period => period.block !== latestBlock);
    for (const period of missed) {
        await adminAlerts.notify('missed', { block: period.block, tickets: period.approvedTickets });
    }
}

startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
});

module.exports = app;
