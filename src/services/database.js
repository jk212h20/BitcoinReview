const initSqlJs = require('sql.js');
const path = require('path');
const fs = require('fs');

// Ensure data directory exists
const dataDir = path.join(__dirname, '../../data');
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = process.env.DATABASE_PATH || path.join(dataDir, 'reviews.db');

// Ensure the directory for the database file exists
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
}

let db = null;
let SQL = null;
/* Signature (mtime + size) of the database file this process last loaded or
   wrote. If another process replaces the file, the in-memory snapshot is stale
   and writing it back would erase that process's changes. */
let loadedFileSignature = null;

function readFileSignature() {
    try {
        const stat = fs.statSync(dbPath);
        return `${stat.mtimeMs}:${stat.size}`;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

/* True between BEGIN and COMMIT/ROLLBACK. Replacing the in-memory database in
   the middle of a transaction would silently discard it, so refreshes wait. */
let transactionActive = false;

function beginTransaction() {
    db.run('BEGIN IMMEDIATE TRANSACTION');
    transactionActive = true;
}

function endTransaction(statement) {
    try {
        db.run(statement);
    } finally {
        transactionActive = false;
    }
}

/* Reload the snapshot from disk when another process changed the file. */
function refreshIfChangedOnDisk() {
    if (!SQL || !db || loadedFileSignature === null || transactionActive) return;
    if (readFileSignature() !== loadedFileSignature) {
        reloadDatabaseFromDisk();
    }
}
const raffleClaimLocks = new Map();

// Initialize database
async function initializeDatabase() {
    console.log(`📂 Database path: ${dbPath}`);
    console.log(`📂 Database directory: ${dbDir} (exists: ${fs.existsSync(dbDir)})`);
    SQL = await initSqlJs();
    
    // Load existing database or create new one
    if (fs.existsSync(dbPath)) {
        const fileBuffer = fs.readFileSync(dbPath);
        db = new SQL.Database(fileBuffer);
        loadedFileSignature = readFileSignature();
    } else {
        db = new SQL.Database();
    }
    
    // Create tables
    db.run(`
        -- Users / participants (email and lnurl are both optional)
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT UNIQUE,
            lnurl_address TEXT,
            opt_out_token TEXT UNIQUE,
            is_active INTEGER DEFAULT 1,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );

        -- Submitted reviews (raffle tickets)
        CREATE TABLE IF NOT EXISTS tickets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,
            review_link TEXT NOT NULL,
            review_text TEXT,
            merchant_name TEXT,
            is_valid INTEGER DEFAULT 0,
            validation_reason TEXT,
            raffle_block INTEGER,
            submitted_at TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (user_id) REFERENCES users(id)
        );

        -- Deposit addresses (track all addresses generated for this app)
        CREATE TABLE IF NOT EXISTS deposit_addresses (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            address TEXT NOT NULL,
            type TEXT NOT NULL,
            is_active INTEGER DEFAULT 1,
            amount_received_sats INTEGER DEFAULT 0,
            payment_hash TEXT,
            invoice TEXT,
            memo TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            received_at TEXT
        );

        -- Submitted reviews (raffle tickets) - add is_featured if missing
        -- (handled below via ALTER TABLE for existing DBs)

        -- Raffle history
        CREATE TABLE IF NOT EXISTS raffles (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            block_height INTEGER NOT NULL,
            block_hash TEXT NOT NULL,
            total_tickets INTEGER NOT NULL,
            winning_index INTEGER NOT NULL,
            winning_ticket_id INTEGER,
            prize_amount_sats INTEGER,
            payment_status TEXT DEFAULT 'pending',
            payment_hash TEXT,
            payment_error TEXT,
            paid_at TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (winning_ticket_id) REFERENCES tickets(id)
        );

        /*
         * Reserve each raffle block before a raffle is created. Existing production
         * data contains duplicate raffle rows, so this separate table protects future
         * draws without deleting or rewriting historical records during startup.
         */
        CREATE TABLE IF NOT EXISTS raffle_locks (
            block_height INTEGER PRIMARY KEY,
            locked_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
    `);

    db.run(`
        INSERT OR IGNORE INTO raffle_locks (block_height)
        SELECT block_height FROM raffles
    `);
    
    // Settings table (key-value store for admin config)
    db.run(`
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
    `);
    
    // Add merchant_name column to tickets if it doesn't exist (migration for existing DBs)
    try {
        db.run(`ALTER TABLE tickets ADD COLUMN merchant_name TEXT`);
        console.log('✅ Added merchant_name column to tickets');
    } catch (e) {
        // Column already exists — that's fine
    }

    // Add tried_bitcoin and merchant_accepted columns (migration for existing DBs)
    try {
        db.run(`ALTER TABLE tickets ADD COLUMN tried_bitcoin INTEGER`);
        console.log('✅ Added tried_bitcoin column to tickets');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE tickets ADD COLUMN merchant_accepted INTEGER`);
        console.log('✅ Added merchant_accepted column to tickets');
    } catch (e) { /* already exists */ }

    // Add is_featured column to tickets if it doesn't exist (migration for existing DBs)
    try {
        db.run(`ALTER TABLE tickets ADD COLUMN is_featured INTEGER DEFAULT 0`);
        console.log('✅ Added is_featured column to tickets');
    } catch (e) {
        // Column already exists — that's fine
    }

    // Add telegram_chat_id column to users table (for player win notifications via Telegram)
    try {
        db.run(`ALTER TABLE users ADD COLUMN telegram_chat_id TEXT`);
        console.log('✅ Added telegram_chat_id column to users');
    } catch (e) { /* already exists */ }

    // Add location_slug column to tickets (multi-location support)
    try {
        db.run(`ALTER TABLE tickets ADD COLUMN location_slug TEXT`);
        console.log('✅ Added location_slug column to tickets');
    } catch (e) { /* already exists */ }

    // LNURL-withdraw claim columns on raffles table (migration for existing DBs)
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN claim_token TEXT`);
        console.log('✅ Added claim_token column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN claim_status TEXT DEFAULT 'pending'`);
        console.log('✅ Added claim_status column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN claim_expires_at TEXT`);
        console.log('✅ Added claim_expires_at column to raffles');
    } catch (e) { /* already exists */ }
    // Manual payout mode: where the winner asked to be paid (additive, nullable)
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN manual_payout_address TEXT`);
        console.log('✅ Added manual_payout_address column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN manual_payout_requested_at TEXT`);
        console.log('✅ Added manual_payout_requested_at column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN claimed_at TEXT`);
        console.log('✅ Added claimed_at column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN claim_payment_hash TEXT`);
        console.log('✅ Added claim_payment_hash column to raffles');
    } catch (e) { /* already exists */ }

    // Winner notification status columns for admin confidence/manual follow-up
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN winner_email TEXT`);
        console.log('✅ Added winner_email column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN winner_email_status TEXT`);
        console.log('✅ Added winner_email_status column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN winner_email_sent_at TEXT`);
        console.log('✅ Added winner_email_sent_at column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN winner_email_error TEXT`);
        console.log('✅ Added winner_email_error column to raffles');
    } catch (e) { /* already exists */ }
    try {
        db.run(`ALTER TABLE raffles ADD COLUMN winner_email_message_id TEXT`);
        console.log('✅ Added winner_email_message_id column to raffles');
    } catch (e) { /* already exists */ }

    // Insert default settings if they don't exist
    const defaultSettings = [
        ['review_mode', 'manual_review'],       // 'auto_approve' or 'manual_review'
        ['review_link_mode', 'google'],         // 'google' or 'all' (all = major review sites)
        ['google_api_key', ''],
        ['raffle_auto_trigger', 'false'],        // 'true' or 'false'
        ['raffle_auto_commit', 'false'],         // legacy and ignored; see raffle_commit_mode
        ['raffle_commit_mode', 'auto'],          // 'auto' draws when the adjustment block is mined; 'manual' waits for the admin button (an alert is sent)
        ['raffle_warning_sent_block', '0'],      // block number of last sent 144-warning
        ['raffle_block_notified', '0'],          // block number of last block-mined notification
        ['extra_telegram_chats', ''],            // comma-separated extra admin chat IDs
        ['pending_telegram_message', ''],        // queued message held during quiet hours
        ['raffle_fund_sats', '0']               // dedicated raffle prize pool balance (sats)
    ];
    for (const [key, value] of defaultSettings) {
        db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`, [key, value]);
    }
    
    // Create indexes
    db.run(`CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_users_lnurl ON users(lnurl_address);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_users_opt_out_token ON users(opt_out_token);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_user_id ON tickets(user_id);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_raffle_block ON tickets(raffle_block);`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_is_valid ON tickets(is_valid);`);
    
    saveDatabase();
    console.log('✅ Database initialized');
}

// Save database to file
function saveDatabase() {
    if (db) {
        const data = db.export();
        const buffer = Buffer.from(data);
        const tempPath = `${dbPath}.${process.pid}.${Date.now()}.tmp`;
        try {
            fs.writeFileSync(tempPath, buffer);
            fs.renameSync(tempPath, dbPath);
            loadedFileSignature = readFileSignature();
        } finally {
            if (fs.existsSync(tempPath)) {
                fs.unlinkSync(tempPath);
            }
        }
    }
}

// Helper to run query and get results
function query(sql, params = []) {
    refreshIfChangedOnDisk();
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const results = [];
    while (stmt.step()) {
        results.push(stmt.getAsObject());
    }
    stmt.free();
    return results;
}

// Helper to run query and get single result
function queryOne(sql, params = []) {
    const results = query(sql, params);
    return results.length > 0 ? results[0] : null;
}

// Helper to run insert/update and return lastInsertRowid
function run(sql, params = []) {
    refreshIfChangedOnDisk();
    db.run(sql, params);
    // IMPORTANT: get last_insert_rowid BEFORE saveDatabase() — db.export() resets it
    const result = db.exec("SELECT last_insert_rowid() as id");
    const lastId = result.length > 0 ? result[0].values[0][0] : null;
    saveDatabase();
    return lastId;
}

// User functions
function createUser(email, lnurlAddress, optOutToken) {
    try {
        const id = run(
            `INSERT INTO users (email, lnurl_address, opt_out_token) VALUES (?, ?, ?)`,
            [email || null, lnurlAddress || null, optOutToken]
        );
        return { id };
    } catch (error) {
        if (error.message.includes('UNIQUE constraint failed')) {
            return { error: 'Email already registered' };
        }
        throw error;
    }
}

function findUserByEmail(email) {
    if (!email) return null;
    return queryOne(`SELECT * FROM users WHERE email = ? AND is_active = 1`, [email]);
}

function findUserByLnurl(lnurlAddress) {
    if (!lnurlAddress) return null;
    return queryOne(`SELECT * FROM users WHERE lnurl_address = ? AND is_active = 1`, [lnurlAddress]);
}

/**
 * Find or create a user based on email and/or lnurl.
 * Tries to match by email first, then lnurl, then creates new.
 * Updates existing user with new info if found.
 */
function findOrCreateUser(email, lnurlAddress, optOutToken) {
    let user = null;
    
    // Try to find by email first
    if (email) {
        user = findUserByEmail(email);
    }
    
    // Try to find by lnurl if not found by email
    if (!user && lnurlAddress) {
        user = findUserByLnurl(lnurlAddress);
    }
    
    if (user) {
        // Public submissions never edit an existing participant. Their email
        // and payout details are not verified here, so letting a later
        // submission overwrite them would let anyone who knows an email
        // redirect that person's prize.
        return { user, created: false };
    }
    
    // Create new user
    const result = createUser(email, lnurlAddress, optOutToken);
    if (result.error) {
        return { error: result.error };
    }
    
    if (!result.id) {
        console.error('createUser returned no id:', JSON.stringify(result));
        // Try to find the user we just created by email or lnurl
        if (email) {
            user = queryOne(`SELECT * FROM users WHERE email = ?`, [email]);
        }
        if (!user && lnurlAddress) {
            user = queryOne(`SELECT * FROM users WHERE lnurl_address = ?`, [lnurlAddress]);
        }
    } else {
        user = queryOne(`SELECT * FROM users WHERE id = ?`, [result.id]);
    }
    
    return { user, created: true };
}

function findUserByOptOutToken(token) {
    return queryOne(`SELECT * FROM users WHERE opt_out_token = ?`, [token]);
}

function deactivateUser(token) {
    run(`UPDATE users SET is_active = 0 WHERE opt_out_token = ?`, [token]);
}

function getAllUsers() {
    return query(`SELECT * FROM users WHERE is_active = 1 ORDER BY created_at DESC`);
}

function getUserCount() {
    const result = queryOne(`SELECT COUNT(*) as count FROM users WHERE is_active = 1`);
    return result ? result.count : 0;
}

/**
 * Set telegram_chat_id on a user record (for win notifications via Telegram)
 */
function setUserTelegramChatId(userId, chatId) {
    run(`UPDATE users SET telegram_chat_id = ? WHERE id = ?`, [chatId, userId]);
}

/**
 * Check if an email has Telegram linked (returns chat ID or null)
 */
function getUserTelegramStatus(email) {
    if (!email) return null;
    const user = queryOne(`SELECT telegram_chat_id FROM users WHERE email = ? AND is_active = 1`, [email]);
    return user ? user.telegram_chat_id : null;
}

// Ticket functions
function createTicket(userId, reviewLink, reviewText, merchantName, raffleBlock, triedBitcoin, merchantAccepted, locationSlug) {
    const id = run(
        `INSERT INTO tickets (user_id, review_link, review_text, merchant_name, raffle_block, tried_bitcoin, merchant_accepted, location_slug) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [userId, reviewLink, reviewText, merchantName, raffleBlock, triedBitcoin ? 1 : 0, merchantAccepted ? 1 : 0, locationSlug || null]
    );
    return { id };
}

function validateTicket(ticketId, isValid, reason) {
    run(
        `UPDATE tickets SET is_valid = ?, validation_reason = ? WHERE id = ?`,
        [isValid ? 1 : 0, reason, ticketId]
    );
}

function updateTicketReviewText(ticketId, reviewText) {
    run(
        `UPDATE tickets SET review_text = ? WHERE id = ?`,
        [reviewText, ticketId]
    );
}

function updateTicketMerchant(ticketId, merchantName) {
    run(
        `UPDATE tickets SET merchant_name = ? WHERE id = ?`,
        [merchantName, ticketId]
    );
}

function findTicketByUserAndLink(userId, reviewLink) {
    return queryOne(`SELECT * FROM tickets WHERE user_id = ? AND review_link = ?`, [userId, reviewLink]);
}

function getValidTicketsForBlock(raffleBlock) {
    return query(`
        SELECT t.*, u.email, u.lnurl_address 
        FROM tickets t 
        JOIN users u ON t.user_id = u.id 
        WHERE t.is_valid = 1 AND t.raffle_block = ? AND u.is_active = 1
        ORDER BY t.id
    `, [raffleBlock]);
}

function getAllTickets() {
    return query(`
        SELECT t.*, u.email, u.lnurl_address
        FROM tickets t 
        LEFT JOIN users u ON t.user_id = u.id 
        ORDER BY t.submitted_at DESC
    `);
}

function getPublicTickets() {
    return query(`
        SELECT t.id, t.review_link, t.review_text, t.merchant_name, t.is_valid, t.validation_reason, t.submitted_at
        FROM tickets t
        ORDER BY t.submitted_at DESC
    `);
}

/**
 * Get only approved tickets for public display.
 * Featured tickets come first, then sorted by submitted_at DESC.
 */
function getApprovedPublicTickets() {
    return query(`
        SELECT t.id, t.review_link, t.review_text, t.merchant_name, t.is_valid, t.validation_reason, t.submitted_at,
               COALESCE(t.is_featured, 0) as is_featured,
               COALESCE(t.tried_bitcoin, 0) as tried_bitcoin,
               COALESCE(t.merchant_accepted, 0) as merchant_accepted
        FROM tickets t
        WHERE t.is_valid = 1
        ORDER BY COALESCE(t.is_featured, 0) DESC, t.submitted_at DESC
    `);
}

/**
 * Set or unset the featured flag on a ticket
 */
function featureTicket(ticketId, isFeatured) {
    run(
        `UPDATE tickets SET is_featured = ? WHERE id = ?`,
        [isFeatured ? 1 : 0, ticketId]
    );
}

function getPendingTickets() {
    return query(`
        SELECT t.*, u.email, u.lnurl_address
        FROM tickets t 
        LEFT JOIN users u ON t.user_id = u.id 
        WHERE t.is_valid = 0 AND t.validation_reason IS NULL
        ORDER BY t.submitted_at DESC
    `);
}

function getUnvalidatedTickets() {
    return query(`
        SELECT t.id, t.review_link, t.review_text, t.merchant_name, t.is_valid, t.validation_reason
        FROM tickets t
        WHERE t.validation_reason IS NULL 
           OR t.validation_reason LIKE 'Auto-validated%'
           OR t.review_text IS NULL
        ORDER BY t.submitted_at ASC
    `);
}

function getTicketById(id) {
    return queryOne(`
        SELECT t.*, u.email, u.lnurl_address 
        FROM tickets t 
        LEFT JOIN users u ON t.user_id = u.id 
        WHERE t.id = ?
    `, [id]);
}

/* Approved tickets grouped by the raffle period (block) they belong to. */
function getTicketBlockCounts() {
    return query(`
        SELECT t.raffle_block AS raffle_block, COUNT(*) AS count
        FROM tickets t
        JOIN users u ON t.user_id = u.id
        WHERE t.is_valid = 1 AND u.is_active = 1 AND t.raffle_block IS NOT NULL
        GROUP BY t.raffle_block
        ORDER BY t.raffle_block
    `);
}

function countValidTicketsForBlock(raffleBlock) {
    const result = queryOne(`
        SELECT COUNT(*) as count 
        FROM tickets t 
        JOIN users u ON t.user_id = u.id 
        WHERE t.is_valid = 1 AND t.raffle_block = ? AND u.is_active = 1
    `, [raffleBlock]);
    return result ? result.count : 0;
}

// Raffle functions
function createRaffle(blockHeight, blockHash, totalTickets, winningIndex, winningTicketId, prizeAmountSats, raffleFundSats, claimToken, claimExpiresAt) {
    const prizeSats = Number(prizeAmountSats || 0);
    if (!Number.isSafeInteger(prizeSats) || prizeSats < 0) {
        const error = new Error('Raffle prize must be a non-negative whole number of sats');
        error.code = 'INVALID_RAFFLE_PRIZE';
        throw error;
    }
    if (prizeSats > 0 && raffleFundSats === undefined) {
        const error = new Error('A positive raffle prize requires an atomically reserved raffle fund balance');
        error.code = 'RAFFLE_FUND_RESERVATION_REQUIRED';
        throw error;
    }
    if (raffleFundSats !== undefined && (!Number.isSafeInteger(raffleFundSats) || raffleFundSats < 0)) {
        const error = new Error('Raffle fund balance must be a non-negative whole number of sats');
        error.code = 'INVALID_RAFFLE_FUND';
        throw error;
    }

    let transactionOpen = false;
    refreshIfChangedOnDisk();
    const databaseBeforeTransaction = db.export();

    try {
        beginTransaction();
        transactionOpen = true;
        db.run(`INSERT OR IGNORE INTO raffle_locks (block_height) VALUES (?)`, [blockHeight]);

        const lockResult = db.exec('SELECT changes() AS changes');
        const lockCreated = lockResult[0].values[0][0] === 1;
        if (!lockCreated) {
            endTransaction('ROLLBACK');
            transactionOpen = false;
            const error = new Error(`Raffle already exists for block #${blockHeight}`);
            error.code = 'DUPLICATE_RAFFLE';
            throw error;
        }

        if (prizeSats > 0) {
            const currentFund = parseInt(
                queryOne(`SELECT value FROM settings WHERE key = 'raffle_fund_sats'`)?.value || '0',
                10
            ) || 0;
            if (currentFund !== raffleFundSats) {
                const error = new Error('Raffle fund changed before this raffle could be committed');
                error.code = 'STALE_RAFFLE_FUND';
                throw error;
            }
            if (currentFund < prizeSats) {
                const error = new Error('Raffle fund cannot cover this prize');
                error.code = 'INSUFFICIENT_RAFFLE_FUND';
                throw error;
            }
            db.run(
                `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('raffle_fund_sats', ?, datetime('now'))`,
                [String(currentFund - prizeSats)]
            );
        }

        db.run(
            `INSERT INTO raffles (block_height, block_hash, total_tickets, winning_index, winning_ticket_id, prize_amount_sats, claim_token, claim_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [blockHeight, blockHash, totalTickets, winningIndex, winningTicketId, prizeSats, claimToken || null, claimExpiresAt || null]
        );
        const idResult = db.exec('SELECT last_insert_rowid() AS id');
        const id = idResult[0].values[0][0];
        endTransaction('COMMIT');
        transactionOpen = false;
        try {
            saveDatabase();
        } catch (error) {
            db = new SQL.Database(databaseBeforeTransaction);
            throw error;
        }
        return { id };
    } catch (error) {
        if (transactionOpen) {
            endTransaction('ROLLBACK');
        }
        throw error;
    }
}

function findRaffleByBlock(blockHeight) {
    return queryOne(`SELECT * FROM raffles WHERE block_height = ?`, [blockHeight]);
}

function markRafflePaid(raffleId, paymentHash = null) {
    run(`UPDATE raffles SET payment_status = 'paid', payment_hash = ?, paid_at = datetime('now') WHERE id = ?`, [paymentHash, raffleId]);
}

function markRafflePaymentFailed(raffleId, error) {
    run(`UPDATE raffles SET payment_status = 'failed', payment_error = ? WHERE id = ?`, [error, raffleId]);
}

function setRaffleWinnerEmailStatus(raffleId, status, winnerEmail, messageId = '', error = '') {
    const sentAt = status === 'sent' ? new Date().toISOString() : null;
    run(
        `UPDATE raffles
         SET winner_email = ?, winner_email_status = ?, winner_email_sent_at = ?, winner_email_message_id = ?, winner_email_error = ?
         WHERE id = ?`,
        [winnerEmail || '', status || '', sentAt, messageId || '', error || '', raffleId]
    );
}

function getUnpaidRaffles() {
    return query(`
        SELECT r.*, t.review_link, u.email, u.lnurl_address
        FROM raffles r
        LEFT JOIN tickets t ON r.winning_ticket_id = t.id
        LEFT JOIN users u ON t.user_id = u.id
        WHERE r.payment_status != 'paid'
        ORDER BY r.created_at DESC
    `);
}

function getAllRaffles() {
    return query(`
        SELECT r.*, t.review_link, u.email, u.lnurl_address
        FROM raffles r
        LEFT JOIN tickets t ON r.winning_ticket_id = t.id
        LEFT JOIN users u ON t.user_id = u.id
        ORDER BY r.created_at DESC
    `);
}

function getRaffleCount() {
    const result = queryOne(`SELECT COUNT(*) as count FROM raffles`);
    return result ? result.count : 0;
}

function getMostRecentlyReviewedMerchant() {
    return queryOne(`
        SELECT merchant_name, review_link, submitted_at
        FROM tickets
        WHERE is_valid = 1
          AND merchant_name IS NOT NULL
          AND merchant_name != ''
        ORDER BY submitted_at DESC
        LIMIT 1
    `);
}

function deleteRaffle(raffleId, refundSats = 0) {
    const raffle = queryOne(`SELECT block_height, payment_status, claim_status FROM raffles WHERE id = ?`, [raffleId]);
    if (!raffle) return false;
    if (raffle.payment_status === 'paid' || raffle.claim_status === 'processing' || raffle.claim_status === 'claimed') {
        const error = new Error('A paid or in-flight raffle cannot be deleted or refunded');
        error.code = 'PAID_RAFFLE';
        throw error;
    }

    let transactionOpen = false;
    const databaseBeforeTransaction = db.export();
    try {
        beginTransaction();
        transactionOpen = true;
        db.run(`DELETE FROM raffles WHERE id = ?`, [raffleId]);
        const refund = Math.max(0, parseInt(refundSats, 10) || 0);
        if (refund > 0) {
            const currentFund = parseInt(queryOne(`SELECT value FROM settings WHERE key = 'raffle_fund_sats'`)?.value || '0', 10) || 0;
            db.run(
                `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('raffle_fund_sats', ?, datetime('now'))`,
                [String(currentFund + refund)]
            );
        }
        const remainingResult = db.exec(`SELECT COUNT(*) AS count FROM raffles WHERE block_height = ${Number(raffle.block_height)}`);
        const remainingRaffles = remainingResult[0].values[0][0];
        if (remainingRaffles === 0) {
            db.run(`DELETE FROM raffle_locks WHERE block_height = ?`, [raffle.block_height]);
        }
        endTransaction('COMMIT');
        transactionOpen = false;
        try {
            saveDatabase();
        } catch (error) {
            db = new SQL.Database(databaseBeforeTransaction);
            throw error;
        }
        return true;
    } catch (error) {
        if (transactionOpen) {
            endTransaction('ROLLBACK');
        }
        throw error;
    }
}

function getLatestRaffle() {
    return queryOne(`
        SELECT r.*, t.review_link, u.email, u.lnurl_address
        FROM raffles r
        LEFT JOIN tickets t ON r.winning_ticket_id = t.id
        LEFT JOIN users u ON t.user_id = u.id
        ORDER BY r.created_at DESC
        LIMIT 1
    `);
}

// Deposit address functions
function createDepositAddress(address, type, invoice = null, paymentHash = null, memo = null) {
    const id = run(
        `INSERT INTO deposit_addresses (address, type, invoice, payment_hash, memo) VALUES (?, ?, ?, ?, ?)`,
        [address, type, invoice, paymentHash, memo]
    );
    return { id };
}

function getActiveDepositAddress(type) {
    return queryOne(`SELECT * FROM deposit_addresses WHERE type = ? AND is_active = 1 ORDER BY created_at DESC LIMIT 1`, [type]);
}

function deactivateDepositAddress(id) {
    run(`UPDATE deposit_addresses SET is_active = 0 WHERE id = ?`, [id]);
}

function deactivateAllDepositAddresses(type) {
    run(`UPDATE deposit_addresses SET is_active = 0 WHERE type = ?`, [type]);
}

function markDepositReceived(id, amountSats) {
    run(`UPDATE deposit_addresses SET amount_received_sats = ?, received_at = datetime('now'), is_active = 0 WHERE id = ?`, [amountSats, id]);
}

/**
 * Credit a deposit to the raffle fund exactly once.
 *
 * The status change and the fund increment happen in ONE transaction, and the
 * status change only applies while the row is still unreceived. A second
 * caller (an overlapping poll, the LND subscription, a retry) therefore finds
 * nothing to change and adds nothing. A crash cannot leave a deposit marked
 * received but missing from the fund, or the reverse.
 *
 * Returns { credited, fundSats }. credited is false when the deposit was
 * already counted.
 */
function creditDeposit(id, amountSats) {
    const amount = Math.max(0, parseInt(amountSats, 10) || 0);
    const databaseBefore = db.export();
    let transactionOpen = false;
    try {
        beginTransaction();
        transactionOpen = true;
        db.run(
            `UPDATE deposit_addresses SET amount_received_sats = ?, received_at = datetime('now'), is_active = 0 WHERE id = ? AND received_at IS NULL`,
            [amount, id]
        );
        const credited = db.getRowsModified() === 1;
        let fundSats = parseInt(queryOne(`SELECT value FROM settings WHERE key = 'raffle_fund_sats'`)?.value || '0', 10) || 0;
        if (credited && amount > 0) {
            fundSats += amount;
            db.run(
                `INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('raffle_fund_sats', ?, datetime('now'))`,
                [String(fundSats)]
            );
        }
        endTransaction('COMMIT');
        transactionOpen = false;
        if (credited) {
            try {
                saveDatabase();
            } catch (error) {
                db = new SQL.Database(databaseBefore);
                throw error;
            }
        }
        return { credited, fundSats };
    } catch (error) {
        if (transactionOpen) {
            endTransaction('ROLLBACK');
        }
        throw error;
    }
}

function getAllDepositAddresses() {
    return query(`SELECT * FROM deposit_addresses ORDER BY created_at DESC`);
}

function getDepositAddressByAddress(address) {
    return queryOne(`SELECT * FROM deposit_addresses WHERE address = ?`, [address]);
}

function getDepositAddressByPaymentHash(paymentHash) {
    return queryOne(`SELECT * FROM deposit_addresses WHERE payment_hash = ?`, [paymentHash]);
}

function getUnpaidLightningInvoices() {
    return query(`SELECT * FROM deposit_addresses WHERE type = 'lightning' AND payment_hash IS NOT NULL AND received_at IS NULL`);
}

function getTotalDonationsReceived() {
    const result = queryOne(`SELECT SUM(amount_received_sats) as total FROM deposit_addresses WHERE amount_received_sats > 0`);
    return result ? (result.total || 0) : 0;
}

// Claim functions (LNURL-withdraw)
function findRaffleByClaimToken(token) {
    if (!token) return null;
    return queryOne(`
        SELECT r.*, t.review_link, u.email, u.lnurl_address
        FROM raffles r
        LEFT JOIN tickets t ON r.winning_ticket_id = t.id
        LEFT JOIN users u ON t.user_id = u.id
        WHERE r.claim_token = ?
    `, [token]);
}

function getRaffleClaimLockPath(raffleId) {
    return `${dbPath}.claim-${raffleId}.lock`;
}

function acquireRaffleClaimLock(raffleId) {
    const existingLock = raffleClaimLocks.get(raffleId);
    if (existingLock) return existingLock;

    const lockPath = getRaffleClaimLockPath(raffleId);
    try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeSync(fd, `${process.pid}\n`);
        const lock = { fd, lockPath };
        raffleClaimLocks.set(raffleId, lock);
        return lock;
    } catch (error) {
        if (error.code === 'EEXIST') return null;
        throw error;
    }
}

function releaseRaffleClaimLock(raffleId) {
    const lock = raffleClaimLocks.get(raffleId);
    if (!lock) return;

    raffleClaimLocks.delete(raffleId);
    try {
        fs.closeSync(lock.fd);
    } finally {
        try {
            fs.unlinkSync(lock.lockPath);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
}

function reloadDatabaseFromDisk() {
    if (!SQL || !fs.existsSync(dbPath)) return;
    const nextDb = new SQL.Database(fs.readFileSync(dbPath));
    if (db) db.close();
    db = nextDb;
    loadedFileSignature = readFileSignature();
}

function changeRaffleClaimState(raffleId, expectedStatus, nextStatus, paymentHash = null, paymentError = null) {
    const lockWasAlreadyHeld = raffleClaimLocks.has(raffleId);
    const lock = acquireRaffleClaimLock(raffleId);
    if (!lock) {
        return { changed: false, status: 'processing' };
    }

    let databaseBeforeTransaction = null;
    let transactionOpen = false;
    let keepLockForReconciliation = false;
    try {
        /* A second process may have changed the snapshot since this process
           loaded it. Read the latest state from disk while holding the claim
           lock, for every claim transition, not only the first reservation. */
        reloadDatabaseFromDisk();
        databaseBeforeTransaction = db.export();

        beginTransaction();
        transactionOpen = true;
        const raffle = queryOne(`SELECT claim_status FROM raffles WHERE id = ?`, [raffleId]);
        if (!raffle || raffle.claim_status !== expectedStatus) {
            endTransaction('ROLLBACK');
            transactionOpen = false;
            if (!lockWasAlreadyHeld) releaseRaffleClaimLock(raffleId);
            return { changed: false, status: raffle ? raffle.claim_status : null };
        }

        if (nextStatus === 'claimed') {
            db.run(
                `UPDATE raffles
                 SET claim_status = 'claimed', claimed_at = datetime('now'), claim_payment_hash = ?,
                     payment_status = 'paid', paid_at = datetime('now'), payment_error = NULL
                 WHERE id = ?`,
                [paymentHash, raffleId]
            );
        } else if (nextStatus === 'pending') {
            db.run(
                `UPDATE raffles SET claim_status = 'pending', payment_status = 'failed', payment_error = ? WHERE id = ?`,
                [paymentError || 'Payment failed', raffleId]
            );
        } else {
            db.run(`UPDATE raffles SET claim_status = ? WHERE id = ?`, [nextStatus, raffleId]);
        }

        endTransaction('COMMIT');
        transactionOpen = false;
        try {
            saveDatabase();
        } catch (error) {
            db = new SQL.Database(databaseBeforeTransaction);
            /* The on-disk state is still processing after a finalization
               failure. Keep the lock so no retry can pay it again. */
            keepLockForReconciliation = nextStatus !== 'processing';
            throw error;
        }
        releaseRaffleClaimLock(raffleId);
        return { changed: true, status: nextStatus };
    } catch (error) {
        try {
            if (transactionOpen) endTransaction('ROLLBACK');
        } finally {
            if (!keepLockForReconciliation) releaseRaffleClaimLock(raffleId);
        }
        throw error;
    }
}

function reserveRaffleClaim(raffleId) {
    const result = changeRaffleClaimState(raffleId, 'pending', 'processing');
    return { reserved: result.changed, status: result.status };
}

function releaseRaffleClaim(raffleId, paymentError) {
    return changeRaffleClaimState(raffleId, 'processing', 'pending', null, paymentError);
}

function markRaffleClaimed(raffleId, paymentHash) {
    if (!paymentHash || typeof paymentHash !== 'string') {
        const error = new Error('A payment hash is required to mark a claim as paid');
        error.code = 'PAYMENT_HASH_REQUIRED';
        throw error;
    }
    return changeRaffleClaimState(raffleId, 'processing', 'claimed', paymentHash);
}

function markRaffleClaimExpired(raffleId) {
    /* Only a pending claim may expire. A claim in processing or claimed must
       never be rewritten by an expiry check. */
    return changeRaffleClaimState(raffleId, 'pending', 'expired');
}

/**
 * Manual payout mode: store where the winner wants to be paid.
 * Allowed only while the claim is still pending and the prize unpaid; the
 * winner may correct a typo by sending it again. Never changes claim_status.
 */
function requestManualPayout(raffleId, address) {
    const raffle = queryOne(`SELECT id, claim_status, payment_status, paid_at FROM raffles WHERE id = ?`, [raffleId]);
    if (!raffle) return { changed: false, reason: 'not_found' };
    if (raffle.claim_status !== 'pending' || raffle.paid_at || raffle.payment_status === 'paid') {
        return { changed: false, reason: raffle.claim_status === 'pending' ? 'already_paid' : raffle.claim_status };
    }
    run(
        `UPDATE raffles SET manual_payout_address = ?, manual_payout_requested_at = datetime('now') WHERE id = ? AND claim_status = 'pending'`,
        [address, raffleId]
    );
    return { changed: true };
}

/**
 * Admin paid a winner by hand. A pending claim becomes 'claimed' (not
 * 'expired'), so the winner's page says the prize was paid.
 */
function markRaffleManuallyPaid(raffleId) {
    const raffle = queryOne(`SELECT claim_status FROM raffles WHERE id = ?`, [raffleId]);
    if (!raffle) return { changed: false, status: null };
    if (raffle.claim_status === 'pending') {
        return changeRaffleClaimState(raffleId, 'pending', 'claimed', null);
    }
    return { changed: false, status: raffle.claim_status };
}

function getExpiredUnclaimedRaffles() {
    return query(`
        SELECT * FROM raffles 
        WHERE claim_status = 'pending' 
          AND claim_expires_at IS NOT NULL 
          AND claim_expires_at < datetime('now')
          AND manual_payout_requested_at IS NULL
    `);
}

// Location-filtered ticket queries
/**
 * Get approved tickets filtered by location slug.
 * If locationSlug is null, returns all approved tickets (backwards compatible).
 */
function getApprovedPublicTicketsByLocation(locationSlug) {
    if (!locationSlug) return getApprovedPublicTickets();
    return query(`
        SELECT t.id, t.review_link, t.review_text, t.merchant_name, t.is_valid, t.validation_reason, t.submitted_at,
               COALESCE(t.is_featured, 0) as is_featured,
               COALESCE(t.tried_bitcoin, 0) as tried_bitcoin,
               COALESCE(t.merchant_accepted, 0) as merchant_accepted,
               t.location_slug
        FROM tickets t
        WHERE t.is_valid = 1 AND t.location_slug = ?
        ORDER BY COALESCE(t.is_featured, 0) DESC, t.submitted_at DESC
    `, [locationSlug]);
}

/**
 * Get the most recently reviewed merchant for a specific location.
 */
function getMostRecentlyReviewedMerchantByLocation(locationSlug) {
    if (!locationSlug) return getMostRecentlyReviewedMerchant();
    return queryOne(`
        SELECT merchant_name, review_link, submitted_at
        FROM tickets
        WHERE is_valid = 1
          AND merchant_name IS NOT NULL
          AND merchant_name != ''
          AND location_slug = ?
        ORDER BY submitted_at DESC
        LIMIT 1
    `, [locationSlug]);
}

// Settings functions
function getSetting(key) {
    const row = queryOne(`SELECT value FROM settings WHERE key = ?`, [key]);
    return row ? row.value : null;
}

function setSetting(key, value) {
    run(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))`, [key, value]);
}

function getAllSettings() {
    const rows = query(`SELECT key, value FROM settings`);
    const settings = {};
    for (const row of rows) {
        settings[row.key] = row.value;
    }
    return settings;
}

module.exports = {
    initializeDatabase,
    
    // User functions
    createUser,
    findUserByEmail,
    findUserByLnurl,
    findOrCreateUser,
    findUserByOptOutToken,
    deactivateUser,
    setUserTelegramChatId,
    getUserTelegramStatus,
    getAllUsers,
    getUserCount,
    
    // Ticket functions
    createTicket,
    validateTicket,
    updateTicketReviewText,
    updateTicketMerchant,
    findTicketByUserAndLink,
    getValidTicketsForBlock,
    getAllTickets,
    getPublicTickets,
    getApprovedPublicTickets,
    getApprovedPublicTicketsByLocation,
    featureTicket,
    getPendingTickets,
    getUnvalidatedTickets,
    getTicketById,
    countValidTicketsForBlock,
    getTicketBlockCounts,
    
    // Raffle functions
    createRaffle,
    findRaffleByBlock,
    markRafflePaid,
    markRafflePaymentFailed,
    setRaffleWinnerEmailStatus,
    getUnpaidRaffles,
    getAllRaffles,
    getRaffleCount,
    deleteRaffle,
    getMostRecentlyReviewedMerchant,
    getMostRecentlyReviewedMerchantByLocation,
    getLatestRaffle,
    
    // Claim functions (LNURL-withdraw)
    findRaffleByClaimToken,
    reserveRaffleClaim,
    releaseRaffleClaim,
    markRaffleClaimed,
    markRaffleClaimExpired,
    getExpiredUnclaimedRaffles,
    requestManualPayout,
    markRaffleManuallyPaid,
    
    // Deposit address functions
    createDepositAddress,
    getActiveDepositAddress,
    deactivateDepositAddress,
    deactivateAllDepositAddresses,
    markDepositReceived,
    creditDeposit,
    getAllDepositAddresses,
    getDepositAddressByAddress,
    getDepositAddressByPaymentHash,
    getUnpaidLightningInvoices,
    getTotalDonationsReceived,
    
    // Settings functions
    getSetting,
    setSetting,
    getAllSettings
};
