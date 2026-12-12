// XSS regression tests.
//
// 1. Renders the real EJS views with hostile data in every untrusted field and
//    asserts the payloads never appear unescaped in the HTML.
// 2. Unit-tests the escape helpers.
// 3. Table-tests the review-link validator (hostname parsing, not substrings).
//
// Run with: node src/tests/xss.test.js

const path = require('path');
const fs = require('fs');
const vm = require('vm');
const ejs = require('ejs');

const ROOT = path.resolve(__dirname, '..', '..');
const VIEWS = path.join(ROOT, 'src', 'views');
const helpers = require('../services/html-escape');
const { validateReviewLink } = require('../services/review-links');

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log('  ok  ' + name);
  } else {
    failures++;
    console.log('  FAIL ' + name + (detail ? ' :: ' + detail : ''));
  }
}

const P1 = '<script>alert(1)</script>';
const P2 = '"><img src=x onerror=alert(1)>';
const P3 = '</script><script>alert(1)</script>';
const P4 = "';alert(1);//";
const PAYLOADS = [P1, P2, P3];
const BAD_URL = 'javascript:alert(1)';

// Things that must never appear in rendered output.
function assertNoRawPayload(label, html) {
  for (const p of PAYLOADS) {
    check(label + ': no raw ' + JSON.stringify(p), !html.includes(p));
  }
  check(label + ': no injected <img onerror>', !/<img[^>]+onerror=/i.test(html));
  check(label + ': no injected alert(1) script element', !/<script[^>]*>\s*alert\(1\)/i.test(html));
  check(label + ': no javascript: href', !/href\s*=\s*["']?\s*javascript:/i.test(html));
}

const DEFAULT_LOCATION = {
  slug: 'roatan', name: 'Roatan', emoji: '🌴', isDefault: true,
  description: 'desc', footerMadeIn: 'Made in Roatan'
};

function baseLocals(extra) {
  return Object.assign({
    title: 'Test',
    seo: require('../services/seo'),
    location: DEFAULT_LOCATION,
    allLocations: [DEFAULT_LOCATION],
    contact: { telegram: '', whatsapp: '', email: '', hasAny: false },
    siteName: 'Reviews Raffle'
  }, helpers.locals, extra || {});
}

function render(view, extra) {
  const file = path.join(VIEWS, view + '.ejs');
  return new Promise((resolve, reject) => {
    ejs.renderFile(file, baseLocals(extra), { views: [VIEWS] }, (err, html) => err ? reject(err) : resolve(html));
  });
}

const ticket = (n) => ({
  id: n, user_id: 1, email: P2, lnurl_address: P1,
  merchant_name: P1, review_link: BAD_URL, review_text: P3,
  validation_reason: P2, is_valid: 0, raffle_block: 900000,
  submitted_at: '2026-01-01T00:00:00Z', tried_bitcoin: 1, merchant_accepted: 1
});

const raffleRow = () => ({
  id: 7, block_height: 900000, block_hash: P3, total_tickets: 3, winning_index: 1,
  email: P1 + '@x.io', lnurl_address: P2, prize_amount_sats: 1000,
  claim_token: P2, claim_status: 'pending', paid_at: null, winner_email_status: 'pending'
});

const raffleInfo = () => ({
  currentHeight: 899000, nextRaffleBlock: 900000, blocksUntilNext: 1000, timeEstimate: P1
});

const btcMapMerchant = () => ({
  id: 'node/1', name: P1, type: P2, address: P3, phone: P2, website: BAD_URL,
  lightning: true, onchain: true, openingHours: P1, location: P2
});

async function main() {
  // ---------- helpers ----------
  console.log('[1] escape helpers');
  check('esc escapes & < > " \' `', helpers.esc('&<>"\'`') === '&amp;&lt;&gt;&quot;&#39;&#96;');
  check('esc(null/undefined) is empty', helpers.esc(null) === '' && helpers.esc(undefined) === '');
  check('esc(number) stringifies', helpers.esc(5) === '5');
  check('safeUrl keeps https', helpers.safeUrl('https://a.example/x?y=1') === 'https://a.example/x?y=1');
  check('safeUrl keeps http', helpers.safeUrl('http://a.example/') === 'http://a.example/');
  check('safeUrl drops javascript:', helpers.safeUrl('javascript:alert(1)') === '');
  check('safeUrl drops JaVaScRiPt: with whitespace', helpers.safeUrl('  JaVaScRiPt:alert(1)') === '');
  check('safeUrl drops data:', helpers.safeUrl('data:text/html,<script>alert(1)</script>') === '');
  check('safeUrl drops control chars', helpers.safeUrl('https://a.example/\n') === 'https://a.example/' || helpers.safeUrl('https://a.example/\u0001x') === '');
  check('safeUrl drops relative paths by default', helpers.safeUrl('/x') === '');
  check('safeUrl allowRelative keeps /x', helpers.safeUrl('/x', { allowRelative: true }) === '/x');
  check('safeUrl allowRelative drops //evil', helpers.safeUrl('//evil.com', { allowRelative: true }) === '');
  check('safeUrl allowRelative drops /\\evil', helpers.safeUrl('/\\evil.com', { allowRelative: true }) === '');
  check('safeUrl drops non-strings garbage', helpers.safeUrl(null) === '' && helpers.safeUrl({}) === '');
  const js = helpers.jsonForScript({ a: P3, b: '\u2028\u2029&' });
  check('jsonForScript has no raw < > &', !/[<>&]/.test(js));
  check('jsonForScript has no raw U+2028/2029', !/[\u2028\u2029]/.test(js));
  check('jsonForScript round-trips', JSON.stringify(vm.runInNewContext('(' + js + ')')) === JSON.stringify({ a: P3, b: '\u2028\u2029&' }));
  check('jsonForScript(undefined) is null', helpers.jsonForScript(undefined) === 'null');

  console.log('\n[2] helpers are wired into app.locals');
  const indexSrc = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');
  check('src/index.js assigns html-escape locals to app.locals',
    /Object\.assign\(app\.locals,\s*require\('\.\/services\/html-escape'\)\.locals\)/.test(indexSrc));

  // ---------- views ----------
  console.log('\n[3] views render hostile data safely');
  let html;

  html = await render('index', {
    raffleInfo: raffleInfo(), drawEstimateIso: P2, userCount: 1, ticketCount: 1, totalRaffles: 2,
    recentlyReviewedMerchant: { merchant_name: P1 },
    latestRaffle: raffleRow(),
    sponsors: [{ name: P1, note: P2, url: BAD_URL, logo: BAD_URL, logoBg: P2 },
               { name: 'Ok', note: 'n', url: 'https://ok.example', logo: '/images/x.webp' }],
    contact: { email: P2, hasAny: true },
    onchainAddress: P2, lightningInvoice: P3
  });
  assertNoRawPayload('index', html);
  check('index: merchant name shown escaped', html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  check('index: safe sponsor link and logo kept', html.includes('href="https://ok.example"') && html.includes('src="/images/x.webp"'));

  html = await render('merchants', { merchants: [btcMapMerchant()], error: P1 });
  assertNoRawPayload('merchants', html);
  check('merchants: name shown escaped', html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  html = await render('merchants', { merchants: [Object.assign(btcMapMerchant(), { website: 'https://shop.example/a?b=1&c=2', phone: '+504 9999-0000' })] });
  check('merchants: https website kept with safe rel',
    /href="https:\/\/shop\.example\/a\?b=1&amp;c=2" target="_blank" rel="noopener noreferrer nofollow ugc"/.test(html));
  check('merchants: phone kept in tel: link', html.includes('href="tel:+504 9999-0000"'));

  html = await render('reviews', {
    reviews: [ticket(1), ticket(2)],
    featuredReviews: [ticket(1)], regularReviews: [ticket(2)], error: P2
  });
  assertNoRawPayload('reviews', html);
  html = await render('reviews', {
    reviews: [Object.assign(ticket(3), { review_link: 'https://maps.app.goo.gl/abc?x="y' })],
    featuredReviews: [], regularReviews: [Object.assign(ticket(3), { review_link: 'https://maps.app.goo.gl/abc?x="y' })]
  });
  check('reviews: quote in a link cannot break out of href', !html.includes('x="y'), 'found raw quote');
  check('reviews: user links carry nofollow ugc', /rel="noopener noreferrer nofollow ugc"/.test(html));

  html = await render('raffles', { raffles: [raffleRow()] });
  assertNoRawPayload('raffles', html);

  html = await render('how-it-works', { raffleInfo: raffleInfo() });
  assertNoRawPayload('how-it-works', html);

  html = await render('error', { error: P1 + P2 });
  assertNoRawPayload('error', html);

  html = await render('opt-out', { error: P3 });
  assertNoRawPayload('opt-out (error)', html);
  html = await render('opt-out', { message: P2 });
  assertNoRawPayload('opt-out (message)', html);

  html = await render('admin-login', { next: P2 });
  assertNoRawPayload('admin-login', html);

  html = await render('claim', { error: P1, raffle: { claim_token: P2, claim_status: 'pending', prize_amount_sats: 1000 }, lnurlEncoded: 'lnurl1abc' });
  assertNoRawPayload('claim (error)', html);

  html = await render('admin-review', { ticket: ticket(5), approveToken: P4, isAdminAuth: false, baseUrl: P4 });
  assertNoRawPayload('admin-review', html);

  html = await render('admin', {
    error: P1, users: [{ id: 1, email: P2, lnurl_address: P1, is_active: 1, created_at: '2026-01-01' }],
    tickets: [ticket(1)], pendingTickets: [ticket(1)],
    raffles: [raffleRow()], raffleInfo: raffleInfo(),
    realRafflePreview: { note: P3, winner: P2 }
  });
  assertNoRawPayload('admin', html);
  check('admin: claim link in onclick cannot break out', !html.includes("copyText('" + P2));

  // submit.ejs embeds merchants as JSON inside a <script>
  html = await render('submit', { merchants: [{ name: P3 + P2, type: 't', lightning: true, onchain: false }] });
  assertNoRawPayload('submit', html);
  const m = html.match(/var _merchants = (.*);\r?\n/);
  check('submit: merchants JSON found', !!m);
  if (m) {
    const parsed = vm.runInNewContext('(' + m[1] + ')');
    check('submit: merchants JSON round-trips the hostile name', parsed[0].name === P3 + P2);
  }

  // ---------- review link validator ----------
  console.log('\n[4] review link validator');
  const accept = [
    ['google', 'https://www.google.com/maps/place/Foo/@16.3,-86.5,17z/data=!4m2'],
    ['google', 'https://google.com/maps?cid=123'],
    ['google', 'https://maps.google.com/maps/place/Foo'],
    ['google', 'https://maps.app.goo.gl/AbCdEf123'],
    ['google', 'https://goo.gl/maps/AbCdEf123'],
    ['google', 'https://g.page/r/CaBcDeF/review'],
    ['google', 'https://g.page/foo'],
    ['google', '  https://www.google.com/maps/contrib/123/reviews  '],
    ['google', 'google.com/maps/place/Foo'],
    ['google', 'maps.app.goo.gl/AbCdEf123'],
    ['all', 'https://www.google.com/maps/place/Foo'],
    ['all', 'https://www.tripadvisor.com/Restaurant_Review-g1-d2-Reviews-Foo.html'],
    ['all', 'https://tripadvisor.com/Hotel_Review-x.html'],
    ['all', 'https://www.yelp.com/biz/foo-roatan'],
    ['all', 'https://www.trustpilot.com/review/foo.com'],
    ['all', 'https://www.facebook.com/foo/reviews'],
    ['all', 'https://maps.apple.com/?q=foo'],
    ['all', 'https://www.apple.com/maps/x'],
    ['all', 'https://www.indeed.com/cmp/Foo'],
    ['all', 'https://www.foursquare.com/v/foo/123'],
    ['all', 'https://www.bbb.org/us/x']
  ];
  const reject = [
    ['google', 'https://evil.com/?google.com/maps'],
    ['google', 'https://evil.com/google.com/maps'],
    ['google', 'https://evil.com/#maps.app.goo.gl'],
    ['google', 'https://google.com.evil.com/maps'],
    ['google', 'https://notgoogle.com/maps'],
    ['google', 'https://evilg.page/foo'],
    ['google', 'https://google.com\u0040evil.com/maps'],
    ['google', 'https://evil.com\u0040google.com/maps'],
    ['google', 'https://user:pw\u0040google.com/maps'],
    ['google', 'https://www.google.com/search?q=maps'],
    ['google', 'http://www.google.com/maps/place/Foo'],
    ['google', 'javascript:alert(1)//google.com/maps'],
    ['google', 'data:text/html,google.com/maps'],
    ['google', 'ftp://google.com/maps'],
    ['google', 'https://www.tripadvisor.com/Restaurant_Review-x.html'],
    ['google', 'https://www.yelp.com/biz/foo'],
    ['google', 'https://google.com/maps/place/a b'],
    ['google', ''],
    ['google', 'not a url'],
    ['all', 'https://evil.com/?tripadvisor.com'],
    ['all', 'https://tripadvisor.com.evil.com/x'],
    ['all', 'https://www.yelp.com/search?find_desc=biz'],
    ['all', 'https://yelp.com.evil.io/biz/foo'],
    ['all', 'https://evil.com/yelp.com/biz/foo'],
    ['all', 'https://www.facebook.com/foo'],
    ['all', 'javascript:alert(1)']
  ];
  for (const [mode, link] of accept) {
    const r = validateReviewLink(link, mode);
    check('[' + mode + '] accepts ' + JSON.stringify(link), r.ok === true && /^https:\/\//.test(r.link), JSON.stringify(r));
  }
  for (const [mode, link] of reject) {
    const r = validateReviewLink(link, mode);
    check('[' + mode + '] rejects ' + JSON.stringify(link), r.ok === false && r.link === null, JSON.stringify(r));
  }
  check('non-string rejected', validateReviewLink(null, 'google').ok === false && validateReviewLink({}, 'all').ok === false);
  check('scheme-less link is normalised to https', validateReviewLink('google.com/maps/x', 'google').link === 'https://google.com/maps/x');

  console.log('\n' + (failures === 0 ? 'ALL XSS TESTS PASSED' : failures + ' XSS TEST(S) FAILED'));
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(err => {
  console.error('xss test crashed:', err);
  process.exit(1);
});
