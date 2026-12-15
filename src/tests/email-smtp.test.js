// Email transport: SMTP (preferred when SMTP_HOST is set), Resend otherwise, dev log when neither.
// Run with: node src/tests/email-smtp.test.js

const assert = require('assert');
const path = require('path');

const sent = [];
let failNext = null;
let transportOptions = null;
const nodemailerPath = require.resolve('nodemailer');
require.cache[nodemailerPath] = {
    id: nodemailerPath, filename: nodemailerPath, loaded: true,
    exports: {
        createTransport(options) {
            transportOptions = options;
            return {
                async sendMail(message) {
                    if (failNext) { const e = failNext; failNext = null; throw e; }
                    sent.push(message);
                    return { messageId: '<test-' + sent.length + '@' + 'mail.test>', accepted: [].concat(message.to), rejected: [] };
                }
            };
        }
    }
};

const emailPath = path.join(__dirname, '..', 'services', 'email.js');
function freshEmail(env) {
    for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM', 'EMAIL_REPLY_TO', 'RESEND_API_KEY']) delete process.env[k];
    Object.assign(process.env, env);
    delete require.cache[emailPath];
    transportOptions = null;
    const email = require(emailPath);
    email.initializeEmail();
    return email;
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log('ok   ' + name); }
    catch (e) { failures++; console.log('FAIL ' + name + ' :: ' + e.message); }
}
const addr = (a, d) => a + '@' + d;

(async () => {
    const quietLog = console.log;
    const logs = [];
    const capture = (...a) => logs.push(a.join(' '));

    await check('no transport configured: dev mode, nothing sent', async () => {
        const email = freshEmail({});
        console.log = capture;
        const r = await email.sendEmail(addr('a', 'x.test'), 's', '<p>h</p>', 't');
        console.log = quietLog;
        assert.strictEqual(r.dev, true);
        assert.strictEqual(sent.length, 0);
    });

    const smtpEnv = { SMTP_HOST: 'mail.example.test', SMTP_USER: addr('raffle', 'example.test'), SMTP_PASS: 'pw-for-test', EMAIL_FROM: 'Reviews Raffle <' + addr('raffle', 'example.test') + '>', RESEND_API_KEY: 're_should_not_be_used' };

    await check('SMTP wins over Resend and uses implicit TLS on 465 with auth', async () => {
        freshEmail(smtpEnv);
        assert.ok(transportOptions, 'createTransport was called');
        assert.strictEqual(transportOptions.host, 'mail.example.test');
        assert.strictEqual(transportOptions.port, 465);
        assert.strictEqual(transportOptions.secure, true);
        assert.deepStrictEqual(transportOptions.auth, { user: addr('raffle', 'example.test'), pass: 'pw-for-test' });
        assert.ok(transportOptions.connectionTimeout > 0 && transportOptions.socketTimeout > 0);
    });

    await check('port 587 uses STARTTLS (secure false, requireTLS)', async () => {
        freshEmail({ ...smtpEnv, SMTP_PORT: '587' });
        assert.strictEqual(transportOptions.port, 587);
        assert.strictEqual(transportOptions.secure, false);
        assert.strictEqual(transportOptions.requireTLS, true);
    });

    await check('SMTP send carries from, to, subject, html, text and returns the message id', async () => {
        const email = freshEmail({ ...smtpEnv, EMAIL_REPLY_TO: addr('owner', 'example.test') });
        console.log = capture;
        const r = await email.sendEmail(addr('winner', 'wallet.test'), 'Subject', '<p>Hi</p>', 'Hi');
        console.log = quietLog;
        assert.strictEqual(r.success, true);
        assert.ok(!r.dev);
        assert.strictEqual(r.messageId, '<test-1' + '@' + 'mail.test>');
        const m = sent[sent.length - 1];
        assert.strictEqual(m.from, smtpEnv.EMAIL_FROM);
        assert.strictEqual(m.to, addr('winner', 'wallet.test'));
        assert.strictEqual(m.replyTo, addr('owner', 'example.test'));
        assert.strictEqual(m.subject, 'Subject');
        assert.strictEqual(m.html, '<p>Hi</p>');
        assert.strictEqual(m.text, 'Hi');
    });

    await check('without EMAIL_FROM the SMTP login is the sender, never the Resend sandbox', async () => {
        const env = { ...smtpEnv }; delete env.EMAIL_FROM;
        const email = freshEmail(env);
        console.log = capture;
        await email.sendEmail(addr('a', 'x.test'), 's', 'h', 't');
        console.log = quietLog;
        const m = sent[sent.length - 1];
        assert.ok(m.from.includes(addr('raffle', 'example.test')));
        assert.ok(!/resend\.dev/.test(m.from));
    });

    await check('array recipients are passed through (admin alerts)', async () => {
        const email = freshEmail(smtpEnv);
        console.log = capture;
        await email.sendEmail([addr('a', 'x.test'), addr('b', 'x.test')], 's', 'h', 't', { redactRecipient: true });
        console.log = quietLog;
        assert.deepStrictEqual(sent[sent.length - 1].to, [addr('a', 'x.test'), addr('b', 'x.test')]);
    });

    await check('SMTP failure is reported as not sent, never as dev or success', async () => {
        const email = freshEmail(smtpEnv);
        failNext = Object.assign(new Error('535 auth failed for ' + addr('raffle', 'example.test')), { responseCode: 535 });
        const errs = [];
        const quietErr = console.error; console.error = (...a) => errs.push(a.join(' '));
        const r = await email.sendEmail(addr('a', 'x.test'), 's', 'h', 't', { redactRecipient: true });
        console.error = quietErr;
        assert.strictEqual(r.success, false);
        assert.ok(!r.dev);
        assert.ok(!errs.join(' ').includes(addr('a', 'x.test')), 'recipient not logged');
        assert.ok(!errs.join(' ').includes('pw-for-test'), 'password never logged');
    });

    await check('incomplete SMTP config (no password) does not silently fall back to dev success', async () => {
        const env = { ...smtpEnv }; delete env.SMTP_PASS; delete env.RESEND_API_KEY;
        const warns = []; const w = console.warn; console.warn = (...a) => warns.push(a.join(' '));
        const email = freshEmail(env);
        console.warn = w;
        const r = await email.sendEmail(addr('a', 'x.test'), 's', 'h', 't');
        assert.strictEqual(r.success, false);
        assert.ok(warns.some(x => /SMTP/.test(x)));
    });

    if (failures) { console.log(`\n${failures} email transport check(s) failed`); process.exit(1); }
    console.log('\nemail transport tests passed');
})();
