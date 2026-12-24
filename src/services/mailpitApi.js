'use strict';
/**
 * Mailpit upstream client (Mailpit v1.35.x, REST /api/v1). Mailpit is an e-mail testing inbox: SMTP in, web UI + REST API out.
 *
 * ENV (operator only, never taken from a tool call):
 *   MAILPIT_URL       base URL of Mailpit, e.g. http://127.0.0.1:8025 (a webroot sub path is fine)
 *   MAILPIT_USERNAME  optional: basic-auth user when Mailpit runs with --ui-auth-file
 *   MAILPIT_PASSWORD  optional: its password (kept in memory, never returned, logged or put into an error message)
 *
 * ISOLATION (verified live, Deep Research round 450): Mailpit has NO users, tenants or per-user permissions. Whoever passes the (single) basic-auth login sees EVERY message in the
 * inbox. The sidecar cannot add isolation Mailpit does not have: point it only at a Mailpit that holds mail the connected users may read.
 *
 * Upstream calls are GET only, with ONE exception: restoring the "unread" flag (PUT /messages) after a message was opened, because Mailpit marks a message as read when GET /message/{id}
 * is called (a GET with a side effect, verified live). Calls used: /info, /webui, /messages, /search, /tags, /message/{id}, /message/{id}/headers, /message/{id}/html-check.
 * NEVER called: /message/{id}/raw (full source with attachments), /message/{id}/part/* (attachment bytes), /message/{id}/link-check (Mailpit fetches every link = outbound requests / SSRF),
 * /message/{id}/release + /send (send mail), DELETE/PUT on messages/tags/search, /chaos, /view/*. /info answers the database FILE PATH and /webui the relay SMTP server: both are filtered.
 * Paths are built from typed segments, the final URL is re-parsed and refused unless its path is byte-identical; redirects are never followed; answers are capped in bytes; timeouts everywhere.
 */
const fetch = require('node-fetch');

const TIMEOUT_MS = 20000;
const MAX_BYTES = 4 * 1024 * 1024;
const fail = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });
const bad = (m) => fail(m, 'validation_error', 422);
const ID_RE = /^[A-Za-z0-9]{8,40}$/;

const v = {
  id(val, k = 'id') { if (typeof val === 'string' && (val === 'latest' || ID_RE.test(val))) return val; throw bad(`${k} must be a message id as the list tools return it (or "latest")`); },
  text(val, k, max = 200, min = 1) {
    if (typeof val !== 'string' || val.length < min || val.length > max) throw bad(`${k} must be a string of ${min} to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,12}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
  bool(val, k) { if (val === true || val === 'true') return true; if (val === false || val === 'false') return false; throw bad(`${k} must be true or false`); },
  date(val, k) { if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val) || Number.isNaN(Date.parse(val))) throw bad(`${k} must be a date YYYY-MM-DD`); return val; },
  /** one search word / address / tag for the structured finder: no quotes, no control characters */
  term(val, k, max = 120) { const s = v.text(val, k, max); if (/["\\]/.test(s)) throw bad(`${k} must not contain quotes or backslashes`); return s; },
};

function path(...parts) {
  const out = [];
  for (const p of parts) {
    if (typeof p === 'string' && /^[a-z0-9-]+$/.test(p)) { out.push(p); continue; }
    if (p && typeof p.id === 'string' && (p.id === 'latest' || ID_RE.test(p.id))) { out.push(p.id); continue; }
    throw fail('invalid path part', 'internal_error', 500);
  }
  return '/' + out.join('/');
}
const id = (x) => ({ id: x });
const config = (env = process.env) => ({ base: String(env.MAILPIT_URL || '').replace(/\/+$/, ''), user: env.MAILPIT_USERNAME || '', pass: env.MAILPIT_PASSWORD || '' });
function qs(params) {
  const q = new URLSearchParams();
  for (const [k, val] of Object.entries(params || {})) { if (val === undefined || val === null || val === '') continue; q.set(k, String(val)); }
  const s = q.toString(); return s ? `?${s}` : '';
}
const arr = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
const pick = (o, keys) => { const r = {}; for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') r[k] = o[k]; return r; };
const addr = (a) => (a && a.Address ? (a.Name ? { name: a.Name, address: a.Address } : { address: a.Address }) : undefined);
const addrs = (l) => arr(l).map(addr).filter(Boolean);
/** a message of /messages or /search. Never the SMTP "Username" field. */
const cleanSummary = (m) => ({ id: m.ID, read: !!m.Read, from: addr(m.From), to: addrs(m.To), cc: addrs(m.Cc), subject: m.Subject, created: m.Created, tags: arr(m.Tags), size: m.Size, attachments: m.Attachments || 0, snippet: m.Snippet });
const cleanAttachment = (a) => ({ part_id: a.PartID, filename: a.FileName, content_type: a.ContentType, size: a.Size, inline: false });
const HEADER_ALLOW = ['from', 'to', 'cc', 'reply-to', 'subject', 'date', 'message-id', 'in-reply-to', 'references', 'list-unsubscribe', 'list-id', 'content-type', 'mime-version', 'x-mailer', 'user-agent', 'precedence', 'auto-submitted', 'return-path', 'received-spf', 'authentication-results'];
const cleanHeaders = (h) => { const r = {}; for (const [k, val] of Object.entries(h || {})) if (HEADER_ALLOW.includes(k.toLowerCase())) r[k] = arr(val).map(String); return r; };
const cap = (s, n) => (typeof s === 'string' ? (s.length > n ? { text: s.slice(0, n), truncated: true } : { text: s, truncated: false }) : { text: '', truncated: false });
/** http(s) links of a body: never fetched here. Unique, max 200. */
function extractLinks(html, text) {
  const out = new Map();
  const add = (u, kind) => { const s = String(u).trim().replace(/&amp;/g, '&'); if (/^https?:\/\/[^\s"'<>]{1,2000}$/i.test(s) && !out.has(s) && out.size < 200) out.set(s, kind); };
  for (const m of String(html || '').matchAll(/<a\s[^>]*href\s*=\s*["']([^"']+)["']/gi)) add(m[1], 'link');
  for (const m of String(html || '').matchAll(/<img\s[^>]*src\s*=\s*["']([^"']+)["']/gi)) add(m[1], 'image');
  for (const m of String(text || '').matchAll(/https?:\/\/[^\s<>"')]{1,2000}/gi)) add(m[0].replace(/[.,;:]+$/, ''), 'text');
  return [...out].map(([url, kind]) => ({ url, kind }));
}

function createClient(env = process.env) {
  function target(apiPath, query) {
    const c = config(env);
    if (!c.base) throw fail('MAILPIT_URL is not configured', 'config_error', 500);
    if (typeof apiPath !== 'string' || !apiPath.startsWith('/') || apiPath.startsWith('//')) throw fail('invalid upstream path', 'internal_error', 500);
    const baseUrl = new URL(c.base);
    const expected = baseUrl.pathname.replace(/\/+$/, '') + '/api/v1' + apiPath;
    const url = `${c.base}/api/v1${apiPath}${qs(query)}`;
    const parsed = new URL(url);
    if (parsed.pathname !== expected || parsed.origin !== baseUrl.origin) throw bad('refused: the request path would leave the intended API endpoint');
    return { c, url };
  }
  async function send(method, apiPath, { query, json, maxBytes = MAX_BYTES } = {}) {
    const { c, url } = target(apiPath, query);
    const headers = { Accept: 'application/json' };
    if (c.user) headers.Authorization = 'Basic ' + Buffer.from(`${c.user}:${c.pass}`).toString('base64');
    if (json) headers['Content-Type'] = 'application/json';
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try { res = await fetch(url, { method, redirect: 'manual', signal: ctl.signal, headers, body: json ? JSON.stringify(json) : undefined }); } catch (e) { clearTimeout(timer); throw fail(`Mailpit is not reachable: ${e.name === 'AbortError' ? 'timeout' : 'connection failed'}`, 'upstream_unreachable', 502); }
    if ([301, 302, 303, 307, 308].includes(res.status)) { clearTimeout(timer); throw fail(`Mailpit answered a redirect (${res.status})`, 'mailpit_error', 502); }
    try {
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > maxBytes) { over = true; res.body.destroy(); reject(fail(`Mailpit answer is larger than ${maxBytes} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      return { res, buf: Buffer.concat(chunks) };
    } catch (e) { if (e.code === 'too_large') throw e; throw fail('Mailpit answer could not be read', 'mailpit_error', 502); } finally { clearTimeout(timer); }
  }
  function upstreamError(res) {
    if (res.status === 401) return fail('Mailpit refused the service login (401)', 'upstream_auth_error', 502);
    if (res.status === 403) return fail('Mailpit refused the request (403)', 'forbidden', 403);
    if (res.status === 404) return fail('Not found', 'not_found', 404);
    if (res.status === 400 || res.status === 422) return fail('Mailpit refused the request (invalid parameters)', 'mailpit_error', 422);
    return fail(`Mailpit answered HTTP ${res.status}`, 'mailpit_error', 502);
  }
  async function get(apiPath, query) {
    const { res, buf } = await send('GET', apiPath, { query });
    if (!res.ok) throw upstreamError(res);
    try { return JSON.parse(buf.toString('utf8')); } catch (_e) { throw fail('Mailpit answered a non-JSON body', 'mailpit_error', 502); }
  }
  /** the ONLY upstream write: put a message back to "unread" after we opened it (Mailpit marks it read on GET /message/{id}). */
  async function markUnread(messageId) {
    const { res } = await send('PUT', path('messages'), { json: { IDs: [v.id(messageId)], Read: false }, maxBytes: 4096 });
    return res.ok;
  }
  /** open one message WITHOUT leaving the read flag changed: remember the flag (via Message-Id search), read, restore. */
  async function message(messageId) {
    let wasUnread = false; let realId = messageId;
    try {
      const h = await get(path('message', id(messageId), 'headers'));
      const mid = arr(h['Message-Id'] || h['Message-ID'])[0];
      if (mid) {
        const s = await get(path('search'), { query: `message-id:${String(mid).replace(/[<>"\s]/g, '')}`, limit: 5 });
        const hit = arr(s.messages).find((m) => messageId === 'latest' || m.ID === messageId) || arr(s.messages)[0];
        if (hit) { wasUnread = hit.Read === false; realId = hit.ID; }
      }
    } catch (e) { if (e.code === 'not_found') throw e; }
    const m = await get(path('message', id(messageId)));
    if (wasUnread) await markUnread(realId).catch(() => false);
    return { m, was_unread: wasUnread };
  }
  return {
    info: () => get(path('info')), webui: () => get(path('webui')),
    messages: (q) => get(path('messages'), q), search: (q) => get(path('search'), q), tags: () => get(path('tags')),
    message, headers: (i) => get(path('message', id(i), 'headers')), htmlCheck: (i) => get(path('message', id(i), 'html-check')), cfg: () => config(env),
  };
}

module.exports = { createClient, path, v, fail, bad, qs, config, arr, pick, cleanSummary, cleanAttachment, cleanHeaders, cap, extractLinks, addrs, addr };
