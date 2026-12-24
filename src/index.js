'use strict';
/**
 * Mailpit AI Connect — Servio sidecar for Mailpit (e-mail testing inbox), over its REST API (v1.35.x).
 *
 * 2.0.0 is a rewrite (Deep Research round 450, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could read every mail, delete mail and SEND mail with the service login),
 * listened on 0.0.0.0, shipped write / send tools in the free package, returned the raw message source, ran Mailpit's link checker (outbound requests) and /info (database file path). Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/mailpitApi.js — typed paths, checked ids, final URL re-checked, GET only (plus restoring the unread flag), timeouts, size caps, field whitelists;
 *   - core = 15 READ tools (src/tools.js). Mailpit has no users: the connected users share the inbox. Write tools: mailpit-ai-connect-pro.
 * Run: MAILPIT_URL=… [MAILPIT_USERNAME=… MAILPIT_PASSWORD=…] SERVIO_PUBLIC_URL=https://… SERVIO_USERS_FILE=… node src/index.js   (listens on 127.0.0.1:${PORT:-3510})
 */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/mailpitApi');
const { tools } = require('./tools');

const PORT = 3510;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const servio = createServio({
    slug: 'mailpit-ai-connect',
    name: 'Mailpit AI Connect',
    version: require('../package.json').version,
    description: 'Mailpit e-mail testing inbox (messages, search, tags, attachments list, links, headers) as read-only Servio tools',
    tools: tools(api),
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Mailpit AI Connect' });
}

module.exports = { createApp };
