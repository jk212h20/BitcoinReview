// HTML/URL/JSON escaping helpers shared by every EJS view.
//
// Most views are written as one big JS template literal passed to
// include('layout', { body: `...${expr}...` }) and layout.ejs prints that body
// with <%- body %>, so every ${expr} is inserted as RAW HTML. Anything that is
// not a hard-coded literal must go through one of these helpers:
//
//   esc(v)          text nodes and quoted attribute values
//   safeUrl(v)      URL attributes (href/src); '' unless http(s)
//   jsonForScript(v) JSON embedded inside an inline <script>
//
// They are exposed to all views through app.locals (src/index.js).

const HTML_ESCAPES = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
    '`': '&#96;'
};

function esc(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/[&<>"'`]/g, ch => HTML_ESCAPES[ch]);
}

/**
 * Returns the URL as a plain string if it parses as an absolute http(s) URL
 * (or, with {allowRelative: true}, a root-relative path), otherwise ''. The result is NOT HTML-escaped: wrap it in esc() when placing
 * it in an attribute (see attrUrl for the combined form).
 */
function safeUrl(value, opts) {
    if (value === null || value === undefined) return '';
    const s = String(value).trim();
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return '';
    // Optional: allow same-site root-relative paths such as /images/logo.webp
    // (but not protocol-relative //host or /\host).
    if (opts && opts.allowRelative && /^\/(?![\/\\])/.test(s)) return s;
    let u;
    try {
        u = new URL(s);
    } catch (e) {
        return '';
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return s;
}

/** safeUrl + esc, ready to drop into a quoted href="..." attribute. */
function attrUrl(value, opts) {
    return esc(safeUrl(value, opts));
}

/**
 * JSON.stringify for embedding inside an inline <script>. Escapes characters
 * that could end the script element or are line terminators in JS source.
 */
function jsonForScript(value) {
    const json = JSON.stringify(value === undefined ? null : value);
    return String(json === undefined ? 'null' : json)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

const locals = { esc, safeUrl, attrUrl, jsonForScript };

module.exports = { esc, safeUrl, attrUrl, jsonForScript, locals };
