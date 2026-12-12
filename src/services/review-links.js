// Review-link validation.
//
// The old check was a substring regex on the whole URL, so
// https://evil.com/?google.com/maps passed. This parses the URL and compares
// the hostname (exact or subdomain) and, where the old regex had one, the path.

// mode 'google' accepts these. Same set the old regex accepted.
const GOOGLE_RULES = [
    { host: 'google.com', path: /^\/maps/ },
    { host: 'maps.app.goo.gl' },
    { host: 'g.page' },
    { host: 'goo.gl', path: /^\/maps/ }
];

// mode 'all' accepts the Google rules plus these.
const OTHER_RULES = [
    { host: 'yelp.com', path: /^\/biz/ },
    { host: 'tripadvisor.com' },
    { host: 'trustpilot.com', path: /^\/review/ },
    { host: 'facebook.com', path: /^\/.+\/reviews/ },
    { host: 'foursquare.com' },
    { host: 'opentable.com' },
    { host: 'zomato.com' },
    { host: 'yellowpages.com' },
    { host: 'bbb.org' },
    { host: 'glassdoor.com' },
    { host: 'indeed.com', path: /^\/cmp/ },
    { host: 'apple.com', path: /^\/maps/ },
    { host: 'maps.apple.com' }
];

function hostMatches(hostname, ruleHost) {
    return hostname === ruleHost || hostname.endsWith('.' + ruleHost);
}

/**
 * Parse a user-supplied review link. Returns the normalised link string
 * (trimmed; "https://" prepended if the user left the scheme off) or null if
 * it is not a plain https URL.
 */
function parseReviewLink(input) {
    if (typeof input !== 'string') return null;
    let s = input.trim();
    if (!s || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
    // Users often paste "google.com/maps/..." without a scheme.
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s) || /^[^/?#:]+:\d+(?:[/?#]|$)/.test(s)) {
        s = 'https://' + s.replace(/^\/\//, '');
    }
    let u;
    try {
        u = new URL(s);
    } catch (e) {
        return null;
    }
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return { url: u, link: s };
}

/**
 * @param {string} link  user input
 * @param {string} mode  'google' (default) or 'all'
 * @returns {{ok: boolean, link: string|null}} normalised link when ok
 */
function validateReviewLink(link, mode) {
    const parsed = parseReviewLink(link);
    if (!parsed) return { ok: false, link: null };
    const rules = mode === 'all' ? GOOGLE_RULES.concat(OTHER_RULES) : GOOGLE_RULES;
    const host = parsed.url.hostname.toLowerCase();
    const path = parsed.url.pathname;
    const ok = rules.some(r => hostMatches(host, r.host) && (!r.path || r.path.test(path)));
    return ok ? { ok: true, link: parsed.link } : { ok: false, link: null };
}

function isValidReviewLink(link, mode) {
    return validateReviewLink(link, mode).ok;
}

module.exports = { validateReviewLink, isValidReviewLink };
