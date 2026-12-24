# Mailpit AI Connect (2.0.0)

Servio sidecar that lets an AI agent (goldnat, Claude, ChatGPT ...) **read** a [Mailpit](https://mailpit.axllent.org) e-mail testing inbox (v1.35.x) through its REST API.
Free core = **15 read-only tools** (`mailpit.*`): list / search / structured find, unread list, by tag, one message (text, optional HTML, attachment names), latest message, headers (allow-list), attachment list, links in a body (listed, not opened), HTML compatibility check, tags, mailbox and sender statistics.
Deleting, marking read, tagging and sending / releasing mail belong to the Pro package (`mailpit-ai-connect-pro`, user confirmation needed there).

## Security
- Inbound: OAuth 2 + PKCE and a scope check (servio-sidecar-kit 1.2.0), per-user rate limit, binds `127.0.0.1` (put a TLS reverse proxy in front).
- Upstream: GET only, plus ONE write: Mailpit marks a message read when it is opened (a GET with a side effect), so the sidecar puts the "unread" flag back. Ids are checked, the final URL is re-checked, redirects are refused, answers are size-capped.
- **No isolation (honest):** Mailpit has no users or tenants. Whoever the sidecar logs in as sees the whole inbox, so every connected user sees every message, including password-reset mails and codes. Point it only at a Mailpit whose content the connected users may read.
- Never returned: the service password, the database file path (`/info`), the relay SMTP server (`/webui`), the SMTP username, `Received` hops, raw source, attachment bytes. Never called: link-check (it makes Mailpit fetch every link), send, release, delete, chaos.

## Run
```
MAILPIT_URL=http://127.0.0.1:8025 [MAILPIT_USERNAME=... MAILPIT_PASSWORD=...] SERVIO_PUBLIC_URL=https://your-host/sidecars/mailpit-ai-connect SERVIO_USERS_FILE=users.json node src/index.js
```
Listens on `127.0.0.1:3510`. `npm test` runs the unit tests against a fake Mailpit.
