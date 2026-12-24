'use strict';
/**
 * Mailpit AI Connect — core (free) tools. READ ONLY: every tool has required_scope 'read'. Deleting, marking read, tagging and SENDING mail belong to the Pro package (separate,
 * user confirmation there). Built against Mailpit v1.35.1 — Deep Research round 450; every route was called live.
 * ISOLATION (verified live): NONE. Mailpit has no users or tenants: whoever the sidecar logs in as sees the whole inbox, so every connected user sees every message. NOT offered
 * because they would leak or act outwards: raw source (all headers + attachments), attachment bytes, link-check (Mailpit fetches the links = SSRF), release / send, the database path of /info,
 * the relay SMTP server of /webui. Opening a message marks it read in Mailpit (a GET with a side effect) — the sidecar puts the "unread" flag back.
 */
const { v, bad, arr, cleanSummary, cleanAttachment, cleanHeaders, cap, extractLinks, addrs } = require('./services/mailpitApi');

const intIn = (p, k, def, min, max) => (p[k] === undefined || p[k] === null || p[k] === '' ? def : v.int(p[k], k, min, max));
const S = {
  id: { type: 'string', description: 'message id, as listMessages / searchMessages return it (or "latest")' },
  page: { type: 'integer', description: 'page number, 1-based (default 1)' },
  pageSize: (def) => ({ type: 'integer', description: `messages per page (default ${def}, max 100)` }),
};
const BODY_CAP = 40000;

function tools(api) {
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `mailpit.${name}`, description, required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const req = (p, k) => { if (p[k] === undefined || p[k] === null || p[k] === '') throw bad(`${k} is required`); return p[k]; };
  async function listPage(p, query) {
    const page = intIn(p, 'page', 1, 1, 100000); const size = intIn(p, 'page_size', 25, 1, 100);
    const r = query === undefined ? await api.messages({ start: (page - 1) * size, limit: size }) : await api.search({ query, start: (page - 1) * size, limit: size });
    const l = arr(r.messages).map(cleanSummary);
    return { page, page_size: size, total: query === undefined ? r.total : r.messages_count, unread: query === undefined ? r.unread : r.messages_unread, count: l.length, messages: l };
  }

  add('getServerInfo', 'Check that Mailpit answers and report its version and which optional checkers (SpamAssassin, Rspamd) are enabled. The database file path and the relay settings are not returned.', {}, [], async () => {
    const i = await api.info(); const w = await api.webui().catch(() => ({}));
    return { ok: true, version: i.Version, latest_version: i.LatestVersion, label: w.Label || null, spamassassin_enabled: !!w.SpamAssassin, rspamd_enabled: !!w.Rspamd, uptime_seconds: i.RuntimeStats && i.RuntimeStats.Uptime };
  });
  add('getMailboxStats', 'Summarise the inbox: number of messages, unread messages, and how many messages carry each tag; plus how many messages SMTP accepted since start.', {}, [], async () => {
    const i = await api.info(); const rs = i.RuntimeStats || {};
    return { total_messages: i.Messages, unread: i.Unread, tags: i.Tags || {}, smtp_accepted: rs.SMTPAccepted, smtp_rejected: rs.SMTPRejected };
  });
  add('listMessages', 'List the messages of the inbox, newest first, in pages (sender, recipients, subject, date, tags, size, attachment count, read flag, short snippet). Does not change any message.', { page: S.page, page_size: S.pageSize(25) }, [], async (p) => listPage(p));
  add('searchMessages', 'Search messages with Mailpit search syntax: plain words search subject, body and addresses; operators from:, to:, cc:, subject:, tag:, has:attachment, is:unread, is:read, after:YYYY-MM-DD, before:YYYY-MM-DD (max 300 characters). Newest first, in pages.',
    { query: { type: 'string', description: 'search words / operators, e.g. from:alice has:attachment' }, page: S.page, page_size: S.pageSize(25) }, ['query'], async (p) => listPage(p, v.text(req(p, 'query'), 'query', 300)));
  add('findMessages', 'Find messages by structured filters (all optional, combined with AND): sender, recipient, subject words, tag, has attachment, unread only, sent after / before a date. Newest first, in pages.', {
    from: { type: 'string', description: 'sender address or name part' }, to: { type: 'string', description: 'recipient address or name part' }, subject: { type: 'string', description: 'words of the subject' },
    tag: { type: 'string', description: 'tag name, as listTags returns it' }, has_attachment: { type: 'boolean', description: 'only messages with attachments' }, unread_only: { type: 'boolean', description: 'only unread messages' },
    after: { type: 'string', description: 'sent on or after this date (YYYY-MM-DD)' }, before: { type: 'string', description: 'sent before this date (YYYY-MM-DD)' }, page: S.page, page_size: S.pageSize(25),
  }, [], async (p) => {
    const parts = [];
    if (p.from !== undefined) parts.push(`from:"${v.term(p.from, 'from')}"`);
    if (p.to !== undefined) parts.push(`to:"${v.term(p.to, 'to')}"`);
    if (p.subject !== undefined) parts.push(`subject:"${v.term(p.subject, 'subject')}"`);
    if (p.tag !== undefined) parts.push(`tag:"${v.term(p.tag, 'tag', 100)}"`);
    if (p.has_attachment !== undefined && v.bool(p.has_attachment, 'has_attachment')) parts.push('has:attachment');
    if (p.unread_only !== undefined && v.bool(p.unread_only, 'unread_only')) parts.push('is:unread');
    if (p.after !== undefined) parts.push(`after:${v.date(p.after, 'after')}`);
    if (p.before !== undefined) parts.push(`before:${v.date(p.before, 'before')}`);
    if (!parts.length) throw bad('give at least one filter (or use listMessages)');
    return listPage(p, parts.join(' '));
  });
  add('listUnreadMessages', 'List the unread messages, newest first, in pages. Does not mark anything read.', { page: S.page, page_size: S.pageSize(25) }, [], async (p) => listPage(p, 'is:unread'));
  add('listMessagesByTag', 'List the messages that carry one tag (name from listTags), newest first, in pages.', { tag: { type: 'string', description: 'tag name' }, page: S.page, page_size: S.pageSize(25) }, ['tag'], async (p) => listPage(p, `tag:"${v.term(req(p, 'tag'), 'tag', 100)}"`));
  add('listTags', 'List the tags in use in the inbox (tag names).', {}, [], async () => { const t = arr(await api.tags()); return { count: t.length, tags: t }; });
  add('getMessage', 'Read one message: sender, recipients, subject, date, tags, plain-text body, and (with include_html) the HTML body; attachment names, types and sizes (never the file content). The message stays unread if it was unread. Bodies are capped at 40000 characters.', {
    id: S.id, include_html: { type: 'boolean', description: 'also return the HTML body (default false)' } }, ['id'], async (p) => {
    const inc = p.include_html === undefined ? false : v.bool(p.include_html, 'include_html');
    const { m, was_unread: unread } = await api.message(v.id(req(p, 'id')));
    const t = cap(m.Text, BODY_CAP); const out = { id: m.ID, was_unread: unread, from: m.From && m.From.Address ? { ...(m.From.Name ? { name: m.From.Name } : {}), address: m.From.Address } : undefined, to: addrs(m.To), cc: addrs(m.Cc), bcc: addrs(m.Bcc), reply_to: addrs(m.ReplyTo),
      subject: m.Subject, date: m.Date, tags: arr(m.Tags), size: m.Size, text: t.text, text_truncated: t.truncated, attachments: arr(m.Attachments).map(cleanAttachment), inline_images: arr(m.Inline).length };
    if (inc) { const h = cap(m.HTML, BODY_CAP); out.html = h.text; out.html_truncated = h.truncated; }
    return { message: out };
  });
  add('getLatestMessage', 'Read the newest message in the inbox (same fields as getMessage, text body only). The message stays unread if it was unread.', {}, [], async () => {
    const { m, was_unread: unread } = await api.message('latest'); const t = cap(m.Text, BODY_CAP);
    return { message: { id: m.ID, was_unread: unread, from: m.From && m.From.Address ? { address: m.From.Address, ...(m.From.Name ? { name: m.From.Name } : {}) } : undefined, to: addrs(m.To), subject: m.Subject, date: m.Date, tags: arr(m.Tags), text: t.text, text_truncated: t.truncated, attachments: arr(m.Attachments).map(cleanAttachment) } };
  });
  add('getMessageHeaders', 'Get the main headers of one message (From, To, Subject, Date, Message-Id, Content-Type, List-Unsubscribe, Authentication-Results ...). Transport hops (Received) and any other header are not returned.', { id: S.id }, ['id'], async (p) => ({ id: v.id(req(p, 'id')), headers: cleanHeaders(await api.headers(v.id(req(p, 'id')))) }));
  add('listAttachments', 'List the attachments of one message: part id, file name, type and size. The file content is never returned.', { id: S.id }, ['id'], async (p) => {
    const { m } = await api.message(v.id(req(p, 'id'))); const l = arr(m.Attachments).map(cleanAttachment); return { id: m.ID, count: l.length, attachments: l };
  });
  add('getMessageLinks', 'List the http(s) links (and image URLs) found in one message body. The links are only listed, NOT opened.', { id: S.id }, ['id'], async (p) => {
    const { m } = await api.message(v.id(req(p, 'id'))); const l = extractLinks(m.HTML, m.Text); return { id: m.ID, count: l.length, links: l };
  });
  add('getHtmlCheck', 'Check the HTML of one message for e-mail client compatibility problems (CSS / HTML features that some clients do not support): warnings with a score and the clients affected. Runs inside Mailpit, nothing is fetched.', { id: S.id }, ['id'], async (p) => {
    const r = await api.htmlCheck(v.id(req(p, 'id'))); const w = arr(r.Warnings).slice(0, 100).map((x) => ({ title: x.Title, description: x.Description, category: x.Category, score: x.Score, results: arr(x.Results).slice(0, 20).map((y) => ({ name: y.Name, support: y.Support, note: y.Note })) }));
    return { id: req(p, 'id'), total_score: r.Total && r.Total.Supported !== undefined ? r.Total : undefined, warning_count: w.length, warnings: w };
  });
  add('getSenderStats', 'Count the messages per sender address over the newest messages (up to 1000 are looked at) and list the top senders.', { limit: { type: 'integer', description: 'how many top senders to return (default 10, max 50)' } }, [], async (p) => {
    const lim = intIn(p, 'limit', 10, 1, 50); const r = await api.messages({ start: 0, limit: 1000 }); const c = new Map();
    for (const m of arr(r.messages)) { const a = m.From && m.From.Address; if (a) c.set(a, (c.get(a) || 0) + 1); }
    const l = [...c].sort((a, b) => b[1] - a[1]).slice(0, lim).map(([address, messages]) => ({ address, messages }));
    return { looked_at: arr(r.messages).length, total: r.total, senders: l };
  });
  return T;
}

module.exports = { tools };
