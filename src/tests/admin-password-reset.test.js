// Admin password recovery switch (ADMIN_PASSWORD_RESET):
//   - does nothing unless the switch is exactly "1"
//   - refuses a short or missing ADMIN_PASSWORD
//   - clears the stored hash, so the env password logs in, and ends old sessions
// Run with: node src/tests/admin-password-reset.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const databasePath = path.join(os.tmpdir(), `bitcoin-review-pwreset-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = databasePath;
delete process.env.ADMIN_PASSWORD;
delete process.env.ADMIN_PASSWORD_RESET;

const db = require('../services/database');
const auth = require('../services/auth');

const ENV_PASSWORD = 'env-password-for-test-1234';
const PANEL_PASSWORD = 'panel-password-for-test-5678';

(async () => {
    await db.initializeDatabase();
    const quiet = console.warn;
    let failures = 0;
    function check(name, fn) {
        try { fn(); console.log('ok   ' + name); }
        catch (e) { failures++; console.log('FAIL ' + name + ' :: ' + e.message); }
    }

    // A password changed in the panel overrides the env value.
    process.env.ADMIN_PASSWORD = ENV_PASSWORD;
    auth.setPassword(PANEL_PASSWORD, db);
    const tokenBefore = auth.createSessionToken();
    check('panel password works, env password does not', () => {
        assert.strictEqual(auth.verifyPassword(PANEL_PASSWORD, db), true);
        assert.strictEqual(auth.verifyPassword(ENV_PASSWORD, db), false);
    });

    console.warn = () => {};
    check('no switch: nothing changes', () => {
        assert.strictEqual(auth.applyPasswordReset(db, { ADMIN_PASSWORD: ENV_PASSWORD }), false);
        assert.strictEqual(auth.verifyPassword(PANEL_PASSWORD, db), true);
    });
    check('switch other than "1": nothing changes', () => {
        assert.strictEqual(auth.applyPasswordReset(db, { ADMIN_PASSWORD: ENV_PASSWORD, ADMIN_PASSWORD_RESET: 'true' }), false);
        assert.strictEqual(auth.verifyPassword(PANEL_PASSWORD, db), true);
    });
    check('short ADMIN_PASSWORD: refused, hash kept', () => {
        assert.strictEqual(auth.applyPasswordReset(db, { ADMIN_PASSWORD: 'short', ADMIN_PASSWORD_RESET: '1' }), false);
        assert.strictEqual(auth.verifyPassword(PANEL_PASSWORD, db), true);
    });
    check('missing ADMIN_PASSWORD: refused, hash kept', () => {
        assert.strictEqual(auth.applyPasswordReset(db, { ADMIN_PASSWORD_RESET: '1' }), false);
        assert.strictEqual(auth.verifyPassword(PANEL_PASSWORD, db), true);
    });
    check('switch on with a strong env password: hash cleared, env password logs in', () => {
        assert.strictEqual(auth.applyPasswordReset(db, { ADMIN_PASSWORD: ENV_PASSWORD, ADMIN_PASSWORD_RESET: '1' }), true);
        assert.strictEqual(db.getSetting('admin_password_hash'), null);
        assert.strictEqual(auth.verifyPassword(ENV_PASSWORD, db), true);
        assert.strictEqual(auth.verifyPassword(PANEL_PASSWORD, db), false);
    });
    check('old sessions end after the reset', () => {
        const fresh = auth.createSessionToken();
        assert.strictEqual(auth.hasValidSession({ headers: { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(fresh)}` } }), true);
        assert.strictEqual(auth.hasValidSession({ headers: { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(tokenBefore)}` } }), false);
    });
    console.warn = quiet;

    try { fs.unlinkSync(databasePath); } catch (e) { /* temp file */ }
    if (failures) { console.log(`${failures} failed`); process.exit(1); }
    console.log('all passed');
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
