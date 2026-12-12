// Claim page test: the LNURL QR must be rendered locally (the LNURL embeds the
// claim token = bearer credential), and an unknown token must not crash the view.
// Run with: node src/tests/claim-page.test.js

const path = require('path');
const fs = require('fs');
const ejs = require('ejs');
const vm = require('vm');
const { bech32 } = require('bech32');

const ROOT = path.resolve(__dirname, '..', '..');
const VIEWS = path.join(ROOT, 'src', 'views');
const TEMPLATE = fs.readFileSync(path.join(VIEWS, 'claim.ejs'), 'utf8');

const FAKE_TOKEN = 'deadbeefcafe0123456789fakeclaimtoken00000000000000000000000000';

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log('  ok  ' + name);
  } else {
    failures++;
    console.log('  FAIL ' + name + (detail ? ' :: ' + detail : ''));
  }
}

function render(locals) {
  return ejs.render(TEMPLATE, locals, { views: [VIEWS], filename: path.join(VIEWS, 'claim.ejs') });
}

function encodeLnurl(url) {
  return bech32.encode('lnurl', bech32.toWords(Buffer.from(url, 'utf8')), 2000).toUpperCase();
}

function externalUrls(html) {
  const out = [];
  const re = /(?:src|href|action)\s*=\s*["'](https?:\/\/[^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) out.push(m[1]);
  return out;
}

function main() {
  console.log('[a] valid pending raffle with a fake token');
  const lnurl = encodeLnurl('http://localhost:3941/api/lnurl/withdraw/' + FAKE_TOKEN);
  let html = '';
  let threw = null;
  try {
    html = render({
      title: 'Claim Your Prize - Reviews Raffle',
      error: null,
      lnurlEncoded: lnurl,
      raffle: {
        id: 1,
        claim_token: FAKE_TOKEN,
        claim_status: 'pending',
        prize_amount_sats: 21000,
        block_height: 900000,
        claim_expires_at: new Date(Date.now() + 86400000).toISOString(),
      },
    });
  } catch (e) { threw = e; }
  check('renders without throwing', !threw, threw && threw.message);
  check('no qrserver.com anywhere', !/qrserver\.com/i.test(html));
  check('no api.qrserver / third-party <img>', !/<img\b[^>]*src\s*=\s*["']https?:/i.test(html));
  const ext = externalUrls(html);
  check('no token in any external URL', !ext.some((u) => u.includes(FAKE_TOKEN) || u.toLowerCase().includes(lnurl.toLowerCase())), ext.join(' '));
  check('no encoded LNURL in any external URL', !ext.some((u) => u.toUpperCase().includes(lnurl)));
  check('vendored qrcode script tag present', html.includes('/vendor/qrcode.min.js'));
  check('local QR container present', html.includes('id="claim-qr"'));
  check('status poll uses the token from the page', html.includes('/api/claim/'));

  // Run the page's inline QR code through the vendored lib the way a browser would.
  const qrSrc = fs.readFileSync(path.join(ROOT, 'public', 'vendor', 'qrcode.min.js'), 'utf8');
  const el = { innerHTML: '', firstChild: null, querySelector: () => null };
  const doc = {
    readyState: 'complete',
    getElementById: (id) => (id === 'claim-qr' ? el : id === 'lnurl-value' ? { value: lnurl } : null),
    addEventListener: () => {},
    hidden: false,
  };
  const ctx = { document: doc, window: { addEventListener: () => {} }, console, navigator: {} };
  ctx.window.document = doc;
  vm.createContext(ctx);
  try {
    vm.runInContext(qrSrc, ctx);
    const inline = html.match(/<script>([\s\S]*?)<\/script>/g).map((s) => s.replace(/<\/?script>/g, ''));
    inline.forEach((code) => vm.runInContext(code, ctx));
    check('inline script generates an SVG QR locally', /<svg/.test(el.innerHTML), el.innerHTML.slice(0, 80));
  } catch (e) {
    check('inline script runs and generates an SVG QR', false, e.message);
  }

  console.log('\n[b] raffle = null (unknown token)');
  let html2 = '';
  let threw2 = null;
  try {
    html2 = render({
      title: 'Claim Prize - Reviews Raffle',
      error: 'Invalid or unknown claim link',
      raffle: null,
      lnurlEncoded: null,
    });
  } catch (e) { threw2 = e; }
  check('renders without throwing', !threw2, threw2 && threw2.message);
  check('shows the error message', html2.includes('Invalid or unknown claim link'));
  check('no qrserver.com', !/qrserver\.com/i.test(html2));
  try {
    const inline2 = (html2.match(/<script>([\s\S]*?)<\/script>/g) || []).map((s) => s.replace(/<\/?script>/g, ''));
    inline2.forEach((code) => new vm.Script(code));
    check('inline scripts still parse', true);
  } catch (e) {
    check('inline scripts still parse', false, e.message);
  }

  console.log('\n[c] raffle undefined entirely');
  let threw3 = null;
  try { render({ title: 't', error: 'x', lnurlEncoded: null }); } catch (e) { threw3 = e; }
  check('renders without throwing', !threw3, threw3 && threw3.message);

  console.log(failures ? '\n' + failures + ' FAILED' : '\nAll claim-page checks passed');
  process.exit(failures ? 1 : 0);
}

main();
