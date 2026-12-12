/**
 * SEO and share-card metadata helpers.
 *
 * One place decides each page's description, canonical URL and robots
 * directive, so the layout and the stand-alone submit page cannot drift.
 * Descriptions state the scope in words only. A live number (entries,
 * prize size) would go stale between deploys.
 */

const SITE_URL = (process.env.PUBLIC_SITE_URL || 'https://bitcoinreviewsraffle.com').replace(/\/$/, '');
const SHARE_IMAGE = SITE_URL + '/images/og-card.jpg?v=1';
const SHARE_IMAGE_ALT = 'Bitcoin Reviews Raffle: a scarlet macaw holding a star in front of a Bitcoin map pin over a Roatan island. Review places on Roatan. Win Bitcoin.';

// Pages that must never be indexed: private links, admin, error pages.
const NOINDEX_PREFIXES = ['/claim', '/opt-out', '/admin'];

function descriptions(placeName) {
    return {
        '/': `Pay with Bitcoin at a business on ${placeName}, write an honest Google or Tripadvisor review, and enter a community-funded raffle that pays real sats.`,
        '/submit': `Paid a ${placeName} merchant with Bitcoin? Paste your Google or Tripadvisor review link to enter the next Bitcoin Reviews Raffle draw.`,
        '/how-it-works': 'Pay with Bitcoin, write an honest review, submit the link. A winner is drawn from a Bitcoin block hash and collects the prize over Lightning.',
        '/merchants': `Find places on ${placeName} and the Bay Islands that accept Bitcoin, so you know where to spend sats and which businesses to review.`,
        '/reviews': `Read approved reviews from people who paid with Bitcoin at ${placeName} businesses. Each one is an entry in the Bitcoin Reviews Raffle.`,
        '/raffles': 'Every Bitcoin Reviews Raffle draw: the Bitcoin block that decided it, how many entries took part and the prize paid to the winner.'
    };
}

/** Remove query string, trailing slash and the location's own /<slug> prefix. */
function normalizePath(path, location) {
    let p = String(path || '/').split('?')[0].split('#')[0];
    if (p.length > 1) p = p.replace(/\/+$/, '');
    if (location && location.slug) {
        const prefix = '/' + location.slug;
        if (p === prefix) p = '/';
        else if (p.startsWith(prefix + '/')) p = p.slice(prefix.length);
    }
    return p || '/';
}

function pageMeta({ path, location, description, noindex } = {}) {
    const placeName = (location && location.name) || 'Roatan';
    const isDefault = !location || location.isDefault;
    const norm = normalizePath(path, location);

    // Non-default location sites live under /<slug>; the canonical keeps the prefix.
    const canonicalPath = isDefault ? norm : (norm === '/' ? '/' + location.slug : '/' + location.slug + norm);
    const hidden = Boolean(noindex) || NOINDEX_PREFIXES.some(pre => norm === pre || norm.startsWith(pre + '/'));
    const map = descriptions(placeName);
    const text = description || map[norm] || map['/'];

    const jsonLd = (!hidden && norm === '/')
        ? {
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            name: 'Bitcoin Reviews Raffle',
            url: SITE_URL + canonicalPath,
            description: text,
            inLanguage: 'en'
        }
        : null;

    return {
        siteUrl: SITE_URL,
        description: text,
        robots: hidden ? 'noindex, nofollow' : null,
        canonical: hidden ? null : SITE_URL + (canonicalPath === '/' ? '/' : canonicalPath),
        image: SHARE_IMAGE,
        imageAlt: SHARE_IMAGE_ALT,
        jsonLd
    };
}

/** Public, indexable paths for /sitemap.xml. */
function sitemapPaths(locations) {
    const pages = ['/', '/submit', '/how-it-works', '/merchants', '/reviews', '/raffles'];
    const paths = pages.slice();
    for (const loc of locations || []) {
        if (loc.isDefault) continue;
        for (const p of pages) paths.push('/' + loc.slug + (p === '/' ? '' : p));
    }
    return paths;
}

function sitemapXml(locations) {
    const urls = sitemapPaths(locations)
        .map(p => `  <url><loc>${SITE_URL}${p}</loc></url>`)
        .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

function robotsTxt() {
    return [
        'User-agent: *',
        'Disallow: /admin',
        'Disallow: /api/',
        'Disallow: /claim/',
        'Disallow: /opt-out',
        '',
        `Sitemap: ${SITE_URL}/sitemap.xml`,
        ''
    ].join('\n');
}

module.exports = { SITE_URL, SHARE_IMAGE, normalizePath, pageMeta, sitemapPaths, sitemapXml, robotsTxt };
