// SEO metadata test: descriptions, canonicals, robots, sitemap and the
// rendered <head> of the shared layout.
// Run with: node src/tests/seo.test.js

const path = require('path');
const ejs = require('ejs');
const seo = require('../services/seo');

const VIEWS = path.join(__dirname, '..', 'views');
const roatan = { slug: 'roatan', name: 'Roatan', isDefault: true };
const austin = { slug: 'austin', name: 'Austin', isDefault: false };

let failures = 0;
function check(name, ok, detail) {
    if (ok) console.log('ok   ' + name);
    else { failures++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

// --- path normalisation and canonicals
check('default location prefix folds into root', seo.normalizePath('/roatan', roatan) === '/');
check('default location sub-page folds', seo.normalizePath('/roatan/submit', roatan) === '/submit');
check('query string and trailing slash removed', seo.normalizePath('/submit/?merchant=x', roatan) === '/submit');
check('home canonical', seo.pageMeta({ path: '/', location: roatan }).canonical === seo.SITE_URL + '/');
check('/roatan canonical points at /', seo.pageMeta({ path: '/roatan', location: roatan }).canonical === seo.SITE_URL + '/');
check('merchant prefill keeps one canonical', seo.pageMeta({ path: '/submit', location: roatan }).canonical === seo.SITE_URL + '/submit');
check('non-default location keeps its prefix', seo.pageMeta({ path: '/austin/submit', location: austin }).canonical === seo.SITE_URL + '/austin/submit');

// --- robots and descriptions
for (const p of ['/claim/abc', '/opt-out', '/admin']) {
    const m = seo.pageMeta({ path: p, location: roatan });
    check('noindex ' + p, m.robots === 'noindex, nofollow' && m.canonical === null);
}
check('explicit noindex wins', seo.pageMeta({ path: '/nope', location: roatan, noindex: true }).robots === 'noindex, nofollow');
check('public page has no robots meta', seo.pageMeta({ path: '/', location: roatan }).robots === null);

for (const p of ['/', '/submit', '/how-it-works', '/merchants', '/reviews', '/raffles']) {
    const d = seo.pageMeta({ path: p, location: roatan }).description;
    check('description length 120-160 ' + p, d.length >= 120 && d.length <= 160, String(d.length));
    check('description has no live number ' + p, !/\d/.test(d), d);
}
check('descriptions differ per page', new Set(['/', '/submit', '/how-it-works', '/merchants', '/reviews', '/raffles']
    .map(p => seo.pageMeta({ path: p, location: roatan }).description)).size === 6);
check('home has WebSite JSON-LD', seo.pageMeta({ path: '/', location: roatan }).jsonLd['@type'] === 'WebSite');
check('inner page has no JSON-LD', seo.pageMeta({ path: '/submit', location: roatan }).jsonLd === null);

// --- sitemap and robots.txt
const xml = seo.sitemapXml([roatan, austin]);
check('sitemap lists home', xml.includes('<loc>' + seo.SITE_URL + '/</loc>'));
check('sitemap lists location pages', xml.includes('/austin/submit') && xml.includes('<loc>' + seo.SITE_URL + '/austin</loc>'));
check('sitemap omits default-location duplicates', !xml.includes('/roatan'));
check('sitemap omits private paths', !/claim|admin|opt-out|api/.test(xml));
const robots = seo.robotsTxt();
check('robots.txt blocks private paths', ['/admin', '/api/', '/claim/', '/opt-out'].every(p => robots.includes('Disallow: ' + p)));
check('robots.txt points to sitemap', robots.includes('Sitemap: ' + seo.SITE_URL + '/sitemap.xml'));

// --- rendered head
ejs.renderFile(path.join(VIEWS, 'seo-head.ejs'), {
    seo,
    title: 'Bitcoin Reviews Raffle: Review Roatan, Win Bitcoin',
    canonicalPath: '/roatan',
    location: roatan
}, (err, html) => {
    check('seo-head renders', !err, err && err.message);
    if (!err) {
        check('head has canonical', html.includes('<link rel="canonical" href="' + seo.SITE_URL + '/">'));
        check('head has og:url', html.includes('property="og:url"'));
        check('head has og:image 1200x630', html.includes('og:image:width" content="1200"') && html.includes('og:image:height" content="630"'));
        check('head has twitter card', html.includes('summary_large_image'));
        check('head has one JSON-LD block', (html.match(/application\/ld\+json/g) || []).length === 1);
    }
    if (failures) { console.log(failures + ' failure(s)'); process.exit(1); }
    console.log('all seo checks passed');
});
