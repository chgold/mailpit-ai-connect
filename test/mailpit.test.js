'use strict';
// node --test test/   — unit tests against a fake Mailpit (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/mailpit.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { v, path, extractLinks, cleanHeaders, cleanSummary, createClient } = require('../src/services/mailpitApi');
const { tools } = require('../src/tools');
const { testUsers, listen, token, call } = require('./helpers');

const seen = []; const state = { read: false };
const M1 = 'AAAAAAAAAAAAAAAAAAAAAA'; const GOOD = 'Basic ' + Buffer.from('ai:pw').toString('base64');
const sum = (id, subj, extra = {}) => ({ ID: id, MessageID: 'x@mailpit', Read: state.read, From: { Name: 'Alice', Address: 'alice@x.test' }, To: [{ Name: '', Address: 'team@x.test' }], Cc: null, Bcc: null, ReplyTo: [], Subject: subj, Created: '2026-12-24T01:00:00Z', Username: 'smtp-secret-user', Tags: ['work'], Size: 100, Attachments: 1, Snippet: 'snip', ...extra });
function upstream() {
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw });
      const u = new URL(req.url, 'http://x'); const p = u.pathname; const send = (st, body) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.headers.authorization !== GOOD) return send(401, 'no');
      if (p.endsWith('/raw') || p.includes('/part/') || p.endsWith('/link-check') || p.endsWith('/release') || p === '/api/v1/send' || p === '/api/v1/chaos' || (req.method !== 'GET' && !(req.method === 'PUT' && p === '/api/v1/messages'))) return send(500, 'must never be called');
      if (p === '/api/v1/info') return send(200, { Version: 'v1.35.1', LatestVersion: 'v1.35.1', Database: '/secret/path/mailpit.db', DatabaseSize: 1, Messages: 2, Unread: 1, Tags: { work: 1 }, RuntimeStats: { Uptime: 5, Memory: 1, SMTPAccepted: 2, SMTPRejected: 0 } });
      if (p === '/api/v1/webui') return send(200, { Label: 'QA', MessageRelay: { Enabled: true, SMTPServer: 'smtp.secret.test' }, SpamAssassin: false, Rspamd: false });
      if (p === '/api/v1/messages' && req.method === 'PUT') { state.read = false; state.put = JSON.parse(raw); return send(200, 'ok'); }
      if (p === '/api/v1/messages') return send(200, { total: 2, unread: 1, count: 2, messages_count: 2, messages_unread: 1, start: Number(u.searchParams.get('start') || 0), messages: [sum(M1, 'Hello'), sum('BBBBBBBBBBBBBBBBBBBBBB', 'World')] });
      if (p === '/api/v1/search') return send(200, { total: 2, count: 1, messages_count: 1, messages_unread: 1, messages: [sum(M1, 'Hello')], q: u.searchParams.get('query') });
      if (p === '/api/v1/tags') return send(200, ['work', 'bulk']);
      if (p === `/api/v1/message/${M1}/headers` || p === '/api/v1/message/latest/headers') return send(200, { 'Message-Id': ['<abc@mailpit>'], From: ['Alice <alice@x.test>'], Received: ['from 172.17.0.2 by x'], 'X-Secret-Header': ['s'], Subject: ['Hello'] });
      if (p === `/api/v1/message/${M1}` || p === '/api/v1/message/latest') { state.read = true; return send(200, { ID: M1, From: { Name: 'Alice', Address: 'alice@x.test' }, To: [{ Name: '', Address: 'team@x.test' }], Cc: [], Bcc: [], ReplyTo: [], Subject: 'Hello', Date: '2026-12-24T01:00:00Z', Tags: ['work'], Username: 'smtp-secret-user', Text: 'see https://a.example/x?y=1.', HTML: '<a href="https://b.example/z">b</a><img src="https://c.example/i.png">', Size: 100, Inline: [], Attachments: [{ PartID: '2', FileName: 'r.pdf', ContentType: 'application/pdf', ContentID: '', Size: 5, Checksums: { MD5: 'x' } }] }); }
      if (p === `/api/v1/message/${M1}/html-check`) return send(200, { Total: { Supported: 90 }, Warnings: [{ Title: 'x', Description: 'd', Category: 'css', Score: 1, Results: [{ Name: 'Gmail', Support: 'no', Note: '' }] }] });
      return send(404, 'not found');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
async function setup() {
  const up = await upstream(); state.read = false;
  const app = createApp({ upstreamEnv: { MAILPIT_URL: up.url, MAILPIT_USERNAME: 'ai', MAILPIT_PASSWORD: 'pw' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const j = async (r) => (await r.json()).data;

test('15 read-only tools, all scope read, readOnlyHint, none for raw / send / delete / link-check', () => {
  const t = tools({}); assert.strictEqual(t.length, 15);
  for (const x of t) { assert.strictEqual(x.required_scope, 'read'); assert.strictEqual(x.annotations.readOnlyHint, true); assert.ok(/^mailpit\.[a-z][A-Za-z]+$/.test(x.name)); assert.strictEqual(x.input_schema.additionalProperties, false); }
  assert.ok(!t.some((x) => /^mailpit\.(getMessageRaw|send|delete|release|linkCheck|markRead|setTags|chaos|getPart|download)/i.test(x.name)));
});
test('Bearer required; basic-auth password never returned; transport secrets filtered', async () => {
  const c = await setup(); try {
    assert.strictEqual((await call(c.s.base, 'mailpit.getServerInfo', null)).status, 401);
    const r = await call(c.s.base, 'mailpit.getServerInfo', c.tok); const txt = await r.text();
    assert.strictEqual(r.status, 200); assert.ok(!txt.includes('/secret/path') && !txt.includes('smtp.secret.test') && !txt.includes('Basic ') && !txt.includes('pw'));
    const m = await j(await call(c.s.base, 'mailpit.listMessages', c.tok)); assert.strictEqual(m.count, 2); assert.ok(!JSON.stringify(m).includes('smtp-secret-user')); assert.deepStrictEqual(m.messages[0].from, { name: 'Alice', address: 'alice@x.test' });
  } finally { c.close(); }
});
test('getMessage: text + attachments metadata, no checksums / username, stays unread (flag restored with the ONE allowed write)', async () => {
  const c = await setup(); try {
    seen.length = 0; const d = await j(await call(c.s.base, 'mailpit.getMessage', c.tok, { id: M1 })); const m = d.message;
    assert.strictEqual(m.subject, 'Hello'); assert.strictEqual(m.was_unread, true); assert.strictEqual(m.attachments[0].filename, 'r.pdf'); assert.deepStrictEqual(Object.keys(m.attachments[0]).sort(), ['content_type', 'filename', 'inline', 'part_id', 'size']);
    assert.ok(!('html' in m)); assert.ok(!JSON.stringify(d).includes('smtp-secret-user') && !JSON.stringify(d).includes('Checksums'));
    assert.strictEqual(state.read, false); assert.deepStrictEqual(state.put, { IDs: [M1], Read: false });
    assert.ok(seen.every((x) => x.method === 'GET' || (x.method === 'PUT' && x.url === '/api/v1/messages')));
    const h = await j(await call(c.s.base, 'mailpit.getMessage', c.tok, { id: M1, include_html: true })); assert.ok(h.message.html.includes('b.example'));
  } finally { c.close(); }
});
test('headers allow-list, links listed not fetched, html-check, tags, stats, sender stats', async () => {
  const c = await setup(); try {
    const h = await j(await call(c.s.base, 'mailpit.getMessageHeaders', c.tok, { id: M1 })); assert.ok(h.headers.Subject && h.headers.From && !h.headers.Received && !h.headers['X-Secret-Header']);
    const l = await j(await call(c.s.base, 'mailpit.getMessageLinks', c.tok, { id: M1 })); assert.deepStrictEqual(l.links.map((x) => x.url).sort(), ['https://a.example/x?y=1', 'https://b.example/z', 'https://c.example/i.png']);
    assert.strictEqual((await j(await call(c.s.base, 'mailpit.getHtmlCheck', c.tok, { id: M1 }))).warning_count, 1);
    assert.deepStrictEqual((await j(await call(c.s.base, 'mailpit.listTags', c.tok))).tags, ['work', 'bulk']);
    const st = await j(await call(c.s.base, 'mailpit.getMailboxStats', c.tok)); assert.strictEqual(st.total_messages, 2); assert.strictEqual(st.unread, 1);
    assert.strictEqual((await j(await call(c.s.base, 'mailpit.getSenderStats', c.tok))).senders[0].address, 'alice@x.test');
    assert.strictEqual((await j(await call(c.s.base, 'mailpit.listAttachments', c.tok, { id: M1 }))).count, 1);
  } finally { c.close(); }
});
test('findMessages builds a safe query; paging maps to start / limit', async () => {
  const c = await setup(); try {
    seen.length = 0; await call(c.s.base, 'mailpit.findMessages', c.tok, { from: 'alice', has_attachment: true, unread_only: true, after: '2026-01-01', tag: 'work', page: 3, page_size: 10 });
    const u = new URL(seen.filter((x) => x.url.startsWith('/api/v1/search')).pop().url, 'http://x');
    assert.strictEqual(u.searchParams.get('query'), 'from:"alice" tag:"work" has:attachment is:unread after:2026-01-01'); assert.strictEqual(u.searchParams.get('start'), '20'); assert.strictEqual(u.searchParams.get('limit'), '10');
  } finally { c.close(); }
});
test('validation: bad ids, bounds, injection, unknown parameters -> 422', async () => {
  const c = await setup(); try {
    for (const [t, a] of [['getMessage', { id: '../x' }], ['getMessage', {}], ['getMessage', { id: `${M1}/raw` }], ['getMessage', { id: `${M1}?x=1` }], ['getMessageHeaders', { id: 5 }], ['getMessageLinks', { id: 'a b' }], ['listAttachments', { id: '' }],
      ['listMessages', { page: 0 }], ['listMessages', { page_size: 101 }], ['listMessages', { page: 'a' }], ['searchMessages', {}], ['searchMessages', { query: '' }], ['searchMessages', { query: 'x'.repeat(301) }], ['searchMessages', { query: 'a\u0000b' }],
      ['findMessages', {}], ['findMessages', { from: 'a" or is:unread' }], ['findMessages', { tag: 'a\\' }], ['findMessages', { after: 'yesterday' }], ['findMessages', { has_attachment: 'yes' }], ['listMessagesByTag', {}], ['getMessage', { id: M1, include_html: 'maybe' }],
      ['getSenderStats', { limit: 0 }], ['getSenderStats', { limit: 51 }], ['getServerInfo', { evil: 1 }], ['listTags', { evil: 1 }]]) {
      const r = await call(c.s.base, `mailpit.${t}`, c.tok, a); assert.strictEqual(r.status, 422, `${t} ${JSON.stringify(a)}`);
    }
  } finally { c.close(); }
});
test('upstream errors: wrong login -> 502 without the password; unreachable -> 502; redirect refused; 404 -> 404', async () => {
  const up = await upstream(); const app = createApp({ upstreamEnv: { MAILPIT_URL: up.url, MAILPIT_USERNAME: 'ai', MAILPIT_PASSWORD: 'wrong-pw' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' }); const r = await call(s.base, 'mailpit.listTags', tok); const body = await r.text(); s.srv.close(); up.srv.close();
  assert.strictEqual(r.status, 502); assert.ok(body.includes('upstream_auth_error')); assert.ok(!body.includes('wrong-pw'));
  const app3 = createApp({ upstreamEnv: { MAILPIT_URL: 'http://127.0.0.1:1' }, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s3 = await listen(app3); const t3 = await token(s3.base, { user: 'reader', scope: 'read' }); const r3 = await call(s3.base, 'mailpit.listTags', t3); s3.srv.close(); assert.strictEqual(r3.status, 502);
  const srv = http.createServer((req, res) => { res.writeHead(307, { location: 'http://127.0.0.1:9/evil' }); res.end(); }); await new Promise((rr) => srv.listen(0, '127.0.0.1', rr));
  const api = createClient({ MAILPIT_URL: `http://127.0.0.1:${srv.address().port}` }); await assert.rejects(() => api.info(), (e) => e.code === 'mailpit_error'); srv.close();
  const c = await setup(); try { assert.strictEqual((await call(c.s.base, 'mailpit.getMessage', c.tok, { id: 'ZZZZZZZZZZZZZZZZZZZZZZ' })).status, 404); } finally { c.close(); }
});
test('helpers: typed paths, ids, links, headers', () => {
  assert.strictEqual(path('message', { id: M1 }, 'headers'), `/message/${M1}/headers`); assert.strictEqual(path('message', { id: 'latest' }), '/message/latest'); assert.throws(() => path('message', '../x')); assert.throws(() => path('message', { id: 'x' })); assert.throws(() => path('a/b'));
  assert.strictEqual(v.id('latest'), 'latest'); assert.throws(() => v.id('x')); assert.throws(() => v.term('a"b', 't'));
  assert.deepStrictEqual(extractLinks('<a href="javascript:alert(1)">x</a><a href="https://ok.example/">ok</a>', 'plain'), [{ url: 'https://ok.example/', kind: 'link' }]);
  assert.deepStrictEqual(Object.keys(cleanHeaders({ Received: ['x'], Subject: ['s'] })), ['Subject']); assert.ok(!('username' in cleanSummary({ Username: 'u', ID: 'x' })));
});
