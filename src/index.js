'use strict';
/*
 * Mailpit AI Connect — Servio Protocol sidecar
 * Wraps the Mailpit REST API (self-hosted email + SMTP testing tool, Go).
 *
 * AUTH: none by default (network-isolated). If MAILPIT_USER/MAILPIT_PASSWORD are set (--ui-auth),
 *   we send Authorization: Basic. Otherwise no auth header.
 *
 * BASE URL (self-hosted): http://<host>:8025   (UI + API on the same port; API under /api/v1/).
 * GOTCHAS: getMessage auto-marks the message as read; DELETE /api/v1/messages WITHOUT a body deletes
 *   EVERYTHING (always pass {IDs:[...]} unless you mean all); ID can be "latest" on get/headers/raw
 *   (but NOT on /part/{PartID}); PartID is a MIME part id (e.g. "1.2"), not a running number; Bcc on
 *   send is a string[] (email only), other recipients are {Email,Name} objects.
 *
 * ENV:
 *   MAILPIT_URL      (e.g. http://localhost:8025)  — /api/v1 is added here
 *   MAILPIT_USER     (optional Basic-auth user)
 *   MAILPIT_PASSWORD (optional Basic-auth password)
 *   PORT             (default 3365)
 *   AICONNECT_EDITION (free|pro, default free)
 */

const express = require('express');
const fetch = require('node-fetch');

const EDITION = (process.env.AICONNECT_EDITION || 'free').toLowerCase();

function config() {
  const base = (process.env.MAILPIT_URL || '').replace(/\/+$/, '');
  const user = process.env.MAILPIT_USER || '';
  const password = process.env.MAILPIT_PASSWORD || '';
  return { base, user, password };
}

async function api(path, { method = 'GET', query, body, expectText = false } = {}) {
  const { base, user, password } = config();
  if (!base) { const e = new Error('MAILPIT_URL not configured'); e.statusCode = 500; e.code = 'config_error'; throw e; }

  let url = base + '/api/v1' + path;
  if (query && Object.keys(query).length) {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      usp.append(k, String(v));
    }
    const qs = usp.toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  }

  const headers = { 'Accept': expectText ? 'text/plain' : 'application/json' };
  if (user) headers['Authorization'] = 'Basic ' + Buffer.from(`${user}:${password}`, 'utf8').toString('base64');
  const opts = { method, headers };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }

  let res;
  try {
    res = await fetch(url, opts);
  } catch (err) {
    const e = new Error(`Mailpit request failed: ${err.message}`);
    e.statusCode = 502; e.code = 'upstream_unreachable'; throw e;
  }

  const text = await res.text();

  if (!res.ok) {
    let msg = `Mailpit API error ${res.status}`;
    if (res.status === 503) msg = 'Mailpit feature not enabled (html-check/link-check/sa-check may be disabled)';
    else if (text) msg = text.slice(0, 300);
    const e = new Error(msg);
    e.statusCode = res.status;
    e.code = res.status === 401 || res.status === 403 ? 'auth_error' : res.status === 404 ? 'not_found' : res.status === 503 ? 'not_implemented' : 'api_error';
    throw e;
  }

  if (expectText) return { content: text };
  if (!text) return {};
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

const tools = [
  {
    name: 'mailpit.listmessages',
    description: 'List messages (newest first). Returns {messages,total,unread,count,start,tags}.',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {
      start: { type: 'integer', description: 'Pagination offset (default 0).' },
      limit: { type: 'integer', description: 'Max results (default 50).' },
    } },
    handler: async (a) => api('/messages', { query: { start: a.start, limit: a.limit } }),
  },
  {
    name: 'mailpit.getmessage',
    description: 'Get a full message by ID (From/To/Subject/HTML/Text/Attachments). ID can be "latest". Auto-marks as read.',
    required_scope: 'read',
    input_schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'Message ID, or "latest".' },
    } },
    handler: async (a) => api(`/message/${encodeURIComponent(a.id)}`),
  },
  {
    name: 'mailpit.getmessageheaders',
    description: 'Get a message\'s headers as an object of arrays. ID can be "latest".',
    required_scope: 'read',
    input_schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'Message ID, or "latest".' },
    } },
    handler: async (a) => api(`/message/${encodeURIComponent(a.id)}/headers`),
  },
  {
    name: 'mailpit.getmessageraw',
    description: 'Get the full raw source of a message (text/plain). ID can be "latest".',
    required_scope: 'read',
    input_schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'Message ID, or "latest".' },
    } },
    handler: async (a) => api(`/message/${encodeURIComponent(a.id)}/raw`, { expectText: true }),
  },
  {
    name: 'mailpit.searchmessages',
    description: 'Search messages (from:/subject:/tag:/before:/after:/is:unread). Returns the same shape as listMessages.',
    required_scope: 'read',
    input_schema: { type: 'object', required: ['query'], properties: {
      query: { type: 'string', description: 'Search query.' },
      start: { type: 'integer', description: 'Pagination offset.' },
      limit: { type: 'integer', description: 'Max results.' },
      tz: { type: 'string', description: 'Timezone for before:/after: filters.' },
    } },
    handler: async (a) => api('/search', { query: { query: a.query, start: a.start, limit: a.limit, tz: a.tz } }),
  },
  {
    name: 'mailpit.deletemessages',
    description: 'Delete messages by ids. Omit ids to delete ALL messages.',
    required_scope: 'write',
    input_schema: { type: 'object', required: [], properties: {
      ids: { type: 'array', description: 'Message ids to delete (omit for all).', items: { type: 'string' } },
    } },
    handler: async (a) => api('/messages', { method: 'DELETE', body: a.ids && a.ids.length ? { IDs: a.ids } : undefined, expectText: true }),
  },
  {
    name: 'mailpit.deletebysearch',
    description: 'Delete all messages matching a search query.',
    required_scope: 'write',
    input_schema: { type: 'object', required: ['query'], properties: {
      query: { type: 'string', description: 'Search query.' },
      tz: { type: 'string', description: 'Timezone for before:/after:.' },
    } },
    handler: async (a) => api('/search', { method: 'DELETE', query: { query: a.query, tz: a.tz }, expectText: true }),
  },
  {
    name: 'mailpit.markread',
    description: 'Mark messages read/unread by ids or search. Omit both ids and search to update all.',
    required_scope: 'write',
    input_schema: { type: 'object', required: ['read'], properties: {
      read: { type: 'boolean', description: 'true = read, false = unread.' },
      ids: { type: 'array', description: 'Message ids.', items: { type: 'string' } },
      search: { type: 'string', description: 'Search query to select messages.' },
    } },
    handler: async (a) => api('/messages', { method: 'PUT', body: { IDs: a.ids, Read: a.read, Search: a.search }, expectText: true }),
  },
  {
    name: 'mailpit.getinfo',
    description: 'Get runtime info (version, database, message/unread counts, tags).',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {} },
    handler: async () => api('/info'),
  },
  {
    name: 'mailpit.sendmessage',
    description: 'Send a message via the API (lands in the Mailpit mailbox). From is required; attachments are base64.',
    required_scope: 'write',
    input_schema: { type: 'object', required: ['from'], properties: {
      from: { type: 'object', description: 'Sender {Email, Name}.' },
      to: { type: 'array', description: 'Recipients: array of {Email, Name}.', items: { type: 'object' } },
      cc: { type: 'array', description: 'Cc recipients: array of {Email, Name}.', items: { type: 'object' } },
      bcc: { type: 'array', description: 'Bcc: array of email STRINGS.', items: { type: 'string' } },
      subject: { type: 'string', description: 'Subject.' },
      text: { type: 'string', description: 'Plain text body.' },
      html: { type: 'string', description: 'HTML body.' },
      tags: { type: 'array', description: 'Tags.', items: { type: 'string' } },
      attachments: { type: 'array', description: 'Array of {Filename, Content(base64), ContentType}.', items: { type: 'object' } },
    } },
    handler: async (a) => api('/send', { method: 'POST', body: {
      From: a.from, To: a.to, Cc: a.cc, Bcc: a.bcc, Subject: a.subject, Text: a.text, HTML: a.html, Tags: a.tags, Attachments: a.attachments,
    } }),
  },
  {
    name: 'mailpit.htmlcheck',
    description: 'Check the HTML email-client compatibility of a message. ID can be "latest". (503 if disabled.)',
    required_scope: 'read',
    input_schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'Message ID, or "latest".' },
    } },
    handler: async (a) => api(`/message/${encodeURIComponent(a.id)}/html-check`),
  },
  {
    name: 'mailpit.linkcheck',
    description: 'Check the links in a message. ID can be "latest".',
    required_scope: 'read',
    input_schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'Message ID, or "latest".' },
      follow: { type: 'boolean', description: 'Follow redirects.' },
    } },
    handler: async (a) => api(`/message/${encodeURIComponent(a.id)}/link-check`, { query: { follow: a.follow } }),
  },
  {
    name: 'mailpit.gettags',
    description: 'List all existing tags.',
    required_scope: 'read',
    input_schema: { type: 'object', required: [], properties: {} },
    handler: async () => api('/tags'),
  },
  {
    name: 'mailpit.settags',
    description: 'Set the tags of messages by ids (replaces existing tags).',
    required_scope: 'write',
    input_schema: { type: 'object', required: ['ids', 'tags'], properties: {
      ids: { type: 'array', description: 'Message ids.', items: { type: 'string' } },
      tags: { type: 'array', description: 'Tags to set.', items: { type: 'string' } },
    } },
    handler: async (a) => api('/tags', { method: 'PUT', body: { IDs: a.ids, Tags: a.tags }, expectText: true }),
  },
];

function loadPro() {
  if (EDITION !== 'pro') return [];
  try {
    const mod = require('../../pro/mailpit-ai-connect-pro');
    if (mod && typeof mod.proTools === 'function') return mod.proTools({ api }) || [];
  } catch (_) { /* pro package not installed */ }
  return [];
}

function allTools() {
  return [...tools, ...loadPro()];
}

function buildManifest() {
  return {
    protocol: 'servio/1.0',
    name: 'mailpit-ai-connect',
    version: '1.0.0',
    description: 'Mailpit email-testing tools over the Mailpit REST API.',
    tools: allTools().map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
      required_scope: t.required_scope,
    })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '16mb' }));

  app.get('/health', (_req, res) => res.json({ ok: true, tools: allTools().length }));

  app.get('/api/aiconnect-manifest', (_req, res) => res.json(buildManifest()));

  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const tool = allTools().find((t) => t.name === req.params.name);
    if (!tool) return res.status(404).json({ success: false, code: 'tool_not_found', error: `Unknown tool: ${req.params.name}` });
    try {
      const data = await tool.handler(req.body || {});
      return res.json({ success: true, data });
    } catch (err) {
      const status = err.statusCode || 500;
      return res.status(status).json({ success: false, code: err.code || 'error', error: err.message });
    }
  });

  return app;
}

if (require.main === module) {
  const port = process.env.PORT || 3365;
  createApp().listen(port, () => console.log(`mailpit-ai-connect listening on ${port} (edition=${EDITION})`));
}

module.exports = { createApp, buildManifest, allTools, tools };
