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
const telegram = require('./services/telegram');
const raffleService = require('./services/raffle');

// Import routes
const apiRoutes = require('./routes/api');
const adminRoutes = require('./routes/admin');
const pageRoutes = require('./routes/pages');
const telegramLink = require('./services/telegram-link');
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
// /api/generate-invoice, /api/telegram/link, etc.) — exactly the surface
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

// Telegram webhook — handles bot messages and invite link flow
if (!process.env.TELEGRAM_WEBHOOK_SECRET) {
    console.warn('⚠️  TELEGRAM_WEBHOOK_SECRET is not set: /telegram/webhook accepts unsigned updates. Register the webhook with secret_token and set this variable.');
}
app.post('/telegram/webhook', express.json(), async (req, res) => {
    // Telegram sends the secret chosen at setWebhook (secret_token) in this header.
    if (!telegramLink.verifyWebhookSecret(req.get('X-Telegram-Bot-Api-Secret-Token'), process.env.TELEGRAM_WEBHOOK_SECRET)) {
        return res.sendStatus(401);
    }
    res.sendStatus(200); // Ack immediately once the sender is verified
    try {
        const update = req.body;

        // Handle inline button callbacks (e.g. unsubscribe button)
        if (update.callback_query) {
            const cb = update.callback_query;
            const cbChatId = String(cb.message.chat.id);
            const data = cb.data || '';
            const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

            if (data.startsWith('unsub_')) {
                const targetId = data.replace('unsub_', '');
                if (targetId === cbChatId) {
                    // Remove from extra chats
                    const extraRaw = db.getSetting('extra_telegram_chats') || '';
                    const extra = extraRaw.split(',').map(s => s.trim()).filter(Boolean).filter(id => id !== cbChatId);
                    db.setSetting('extra_telegram_chats', extra.join(','));

                    // Answer the callback (removes loading spinner)
                    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/answerCallbackQuery`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ callback_query_id: cb.id, text: 'Removed ✓' })
                    });

                    // Edit the original message to confirm
                    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/editMessageText`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            chat_id: cbChatId,
                            message_id: cb.message.message_id,
                            text: `🔕 *Done* — you've been removed from Reviews Raffle admin notifications.\n\nYou can be re-added by the admin at any time.`,
                            parse_mode: 'Markdown'
                        })
                    });
                }
            }
            return;
        }

        const msg = update.message || update.edited_message;
        if (!msg) return;
        const chatId = String(msg.chat.id);
        const text = (msg.text || '').trim();
        const firstName = msg.from?.first_name || '';

        // Handle /start command (may include invite PIN or notify link PIN)
        if (text.startsWith('/start')) {
            const payload = text.split(' ')[1] || '';

            // ── Player notification linking: /start notify_<PIN> ──
            if (payload.startsWith('notify_')) {
                const pin = payload.replace('notify_', '');
                const pendingRaw = db.getSetting('telegram_link_pins') || '{}';
                let pending = {};
                try { pending = JSON.parse(pendingRaw); } catch(e) {}

                if (pending[pin] && pending[pin].expires > Date.now()) {
                    const linkEmail = pending[pin].email;
                    
                    // Find user by email
                    const user = db.findUserByEmail(linkEmail);
                    if (user) {
                        // Check if already linked
                        if (user.telegram_chat_id === chatId) {
                            await telegram.sendMessage(chatId,
                                `✅ <b>Already connected${firstName ? ', ' + firstName : ''}!</b>\n\nYour Telegram is linked to <code>${telegramLink.escapeHtml(linkEmail)}</code>.\n\nYou'll receive raffle win notifications here. 🎉`
                            );
                        } else {
                            // Save the chat ID to the user record
                            db.setUserTelegramChatId(user.id, chatId);
                            
                            // Remove used PIN
                            delete pending[pin];
                            db.setSetting('telegram_link_pins', JSON.stringify(pending));
                            
                            await telegram.sendMessage(chatId,
                                `✅ <b>Telegram connected${firstName ? ', ' + firstName : ''}!</b>\n\n📧 Linked to: <code>${telegramLink.escapeHtml(linkEmail)}</code>\n\nIf you win a raffle, you'll get a notification right here with your claim link! 🎰⚡\n\nYou can close this chat and go back to the review form.`
                            );
                            
                            console.log(`📱 Telegram linked: ${linkEmail} → chat ${chatId}`);
                        }
                    } else {
                        // User doesn't exist yet — they need to submit a review first
                        // But we can still store the link for when they do
                        // For now, just tell them to submit first
                        await telegram.sendMessage(chatId,
                            `⚠️ No account found for <code>${telegramLink.escapeHtml(linkEmail)}</code>.\n\nPlease submit your review first, then connect Telegram.`
                        );
                    }
                } else {
                    await telegram.sendMessage(chatId,
                        `👋 Hi${firstName ? ' ' + firstName : ''}!\n\nThis link has expired. Go back to the review form and click "Connect Telegram" again to get a fresh link.`
                    );
                }
                return;
            }

            // ── Admin invite: /start <PIN> (no prefix) ──
            const pin = payload;

            if (pin) {
                // Validate invite PIN against stored pending invites
                const pendingRaw = db.getSetting('telegram_invite_pins') || '{}';
                let pending = {};
                try { pending = JSON.parse(pendingRaw); } catch(e) {}

                if (pending[pin] && pending[pin].expires > Date.now()) {
                    // Valid PIN — check if already registered
                    const extraRaw = db.getSetting('extra_telegram_chats') || '';
                    const extra = extraRaw.split(',').map(s => s.trim()).filter(Boolean);
                    const alreadyAdmin = extra.includes(chatId) || chatId === process.env.TELEGRAM_CHAT_ID;

                    if (alreadyAdmin) {
                        // Already registered — tell them and offer unsubscribe button
                        const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
                        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                chat_id: chatId,
                                text: `ℹ️ *You're already signed up for admin alerts${firstName ? ', ' + firstName : ''}!*\n\nYou currently receive Reviews Raffle notifications.\n\nWould you like to stop receiving them?`,
                                parse_mode: 'Markdown',
                                reply_markup: {
                                    inline_keyboard: [[
                                        { text: '🔕 Stop notifications', callback_data: `unsub_${chatId}` }
                                    ]]
                                }
                            })
                        });
                        return;
                    }

                    extra.push(chatId);
                    db.setSetting('extra_telegram_chats', extra.join(','));

                    // Remove used PIN
                    delete pending[pin];
                    db.setSetting('telegram_invite_pins', JSON.stringify(pending));

                    await telegram.sendMessage(chatId,
                        `✅ <b>Welcome${firstName ? ', ' + firstName : ''}!</b>\n\nYou've been added as a Reviews Raffle admin.\n\nYou'll now receive notifications for new reviews and raffle events.\n\nYour chat ID: <code>${chatId}</code>`
                    );
                } else {
                    // Invalid or expired PIN — just reply with chat ID
                    await telegram.sendMessage(chatId,
                        `👋 Hi${firstName ? ' ' + firstName : ''}!\n\nThis invite link is invalid or has expired.\n\nAsk the admin to generate a new one.`, 'HTML'
                    );
                }
            } else {
                // Plain /start with no PIN — reply with chat ID
                await telegram.sendMessage(chatId,
                    `👋 Hi${firstName ? ' ' + firstName : ''}!\n\nYour Telegram chat ID is:\n<code>${chatId}</code>\n\nShare this with the Reviews Raffle admin to receive notifications.`
                );
            }
        } else {
            // Any other message — reply with chat ID
            await telegram.sendMessage(chatId,
                `👋 Hi${firstName ? ' ' + firstName : ''}!\n\nYour Telegram chat ID is:\n<code>${chatId}</code>\n\nShare this with the Reviews Raffle admin to receive notifications.`
            );
        }
    } catch (e) {
        console.error('Telegram webhook error:', e.message);
    }
});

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

    // Raffle events + Telegram delivery every 5 minutes
    setInterval(async () => {
        // Deliver any held Telegram notifications (quiet hours ended)
        try {
            await telegram.deliverPendingNotifications(db);
        } catch (err) {
            console.warn('Telegram delivery check error:', err.message);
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
        await telegram.notifyRaffleWarning(nextRaffleBlock, approvedTickets, db);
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
        await alertAdminOnce(`draw-error:${failedBlock}`,
            `❌ <b>Raffle draw failed</b> for block #${failedBlock.toLocaleString()}\n\n${err.message}\n\nRetrying every 5 minutes. You can also run it manually: ${process.env.BASE_URL || ''}/admin`);
        throw err;
    }

    if (outcome.action === 'committed') {
        db.setSetting('raffle_block_notified', String(outcome.block));
    } else if (outcome.action === 'manual_due') {
        await alertAdminOnce(`manual-due:${outcome.block}`,
            `🎰 <b>Raffle block #${outcome.block.toLocaleString()} is mined</b>\n\n${outcome.tickets} approved ticket(s). Draw mode is <b>manual</b>, so nothing was drawn.\nRun it at ${process.env.BASE_URL || ''}/admin`);
    } else if (outcome.action === 'no_prize') {
        await alertAdminOnce(`no-prize:${outcome.block}`,
            `⚠️ <b>Raffle block #${outcome.block.toLocaleString()} is mined</b> with ${outcome.tickets} approved ticket(s), but the prize pool is empty, so no draw ran. Top up the pool and run it from ${process.env.BASE_URL || ''}/admin`);
    }

    // ── 3. Periods that ended without a draw but still hold approved tickets ──
    // These are never drawn automatically (each draw spends half of the pool);
    // the admin decides. One alert per period.
    const latestBlock = bitcoin.getCurrentRaffleBlock(currentHeight);
    const missed = (await raffleService.getMissedPeriods()).filter(period => period.block !== latestBlock);
    for (const period of missed) {
        await alertAdminOnce(`missed:${period.block}`,
            `📭 <b>Undrawn raffle period</b>\n\nBlock #${period.block.toLocaleString()} was mined with ${period.approvedTickets} approved ticket(s) but no raffle ran.\nDecide whether to run a catch-up draw (it spends half of the pool): ${process.env.BASE_URL || ''}/admin`);
    }
}

/**
 * Send an admin Telegram alert once per key (kept in settings, last 50 keys),
 * so a 5-minute watcher does not repeat itself.
 */
async function alertAdminOnce(key, message) {
    let sent = [];
    try { sent = JSON.parse(db.getSetting('raffle_alerts_sent') || '[]'); } catch (e) { sent = []; }
    if (sent.includes(key)) return;
    sent.push(key);
    db.setSetting('raffle_alerts_sent', JSON.stringify(sent.slice(-50)));
    for (const chatId of telegram.getAdminChatIds(db)) {
        try { await telegram.sendMessage(chatId, message); }
        catch (err) { console.error('Admin alert failed:', err.message); }
    }
}

/**
 * Commit raffle result for a given block height.
 * ALWAYS called when the raffle block is mined — the result is deterministic.
 * The `autoPay` flag controls whether payment is also sent automatically.
 */
async function commitRaffleResult(blockHeight, autoPay) {
    try {
        const { v4: uuidv4 } = require('uuid');
        const blockHash = await bitcoin.getBlockHash(blockHeight);
        const tickets = db.getValidTicketsForBlock(blockHeight);

        if (tickets.length === 0) {
            console.log(`⚠️ Raffle block #${blockHeight}: no valid tickets — raffle skipped.`);
            const chatIds = telegram.getAdminChatIds(db);
            for (const chatId of chatIds) {
                await telegram.sendMessage(chatId, `⚠️ <b>Raffle block #${blockHeight} mined</b>\n\nNo approved tickets in the pool — raffle skipped.`);
            }
            return;
        }

        const winnerIndex = bitcoin.selectWinnerIndex(blockHash, tickets.length);
        const winningTicket = tickets[winnerIndex];
        
        // Prize = 50% of the raffle fund (the other 50% carries over to the next raffle)
        const currentFund = parseInt(db.getSetting('raffle_fund_sats') || '0');
        const prizeSats = Math.floor(currentFund / 2);
        const claimToken = uuidv4();
        const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        
        const raffle = db.createRaffle(
            blockHeight, blockHash, tickets.length, winnerIndex, winningTicket.id, prizeSats || null,
            prizeSats > 0 ? currentFund : undefined,
            claimToken,
            expiresAt
        );

        if (prizeSats > 0) {
            console.log(`🎯 Raffle fund: ${currentFund} - ${prizeSats} (prize) = ${currentFund - prizeSats} sats remaining`);
        }

        console.log(`🎰 Raffle committed! Block #${blockHeight}, hash: ${blockHash.substring(0, 16)}..., winner index: ${winnerIndex}/${tickets.length}, ticket #${winningTicket.id}`);
        console.log(`🔗 Claim link created (block #${blockHeight})`);

        // Notify via Telegram (always — include claim link for admin)
        await telegram.notifyRaffleResult(
            { block_height: blockHeight, total_tickets: tickets.length, prize_amount_sats: prizeSats },
            winningTicket,
            db
        );

        // Send winner email with claim link (LNURL-withdraw)
        if (winningTicket.email) {
            email.sendWinnerEmail(
                winningTicket.email, prizeSats, claimToken, blockHeight
            ).catch(err => console.error('Winner claim email error:', err));
        }

        // Send winner Telegram notification (if they linked their Telegram)
        if (winningTicket.email) {
            const winnerUser = db.findUserByEmail(winningTicket.email);
            if (winnerUser && winnerUser.telegram_chat_id) {
                telegram.notifyWinner(winnerUser.telegram_chat_id, prizeSats, claimToken, blockHeight)
                    .catch(err => console.error('Winner Telegram notification error:', err));
            }
        }

        console.log(`📧 Claim link sent to winner. Prize will be paid when they scan the QR code.`);
    } catch (err) {
        console.error('Raffle commit error:', err.message);
        // Notify admin of the failure
        try {
            const chatIds = telegram.getAdminChatIds(db);
            for (const chatId of chatIds) {
                await telegram.sendMessage(chatId, `❌ <b>Raffle commit FAILED</b> for block #${blockHeight}\n\nError: ${err.message}\n\nPlease run manually: ${process.env.BASE_URL}/admin`);
            }
        } catch (e) {}
    }
}

startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
});

module.exports = app;
