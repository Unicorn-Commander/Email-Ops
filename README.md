# Email-Ops

Agent-drafted email with a human approval inbox, for a small company and its AI agents.

Email-Ops is one app in the open-source [Unicorn Commander](https://unicorncommander.ai) suite. It gives a small company and its AI agents a shared mailbox: agents draft, triage and prepare mail, humans approve what goes out, and every unattended send is written to an audit log.

## What it does today

- **Unified inbox.** Search, read, reply, reply-all, forward, flag and move threads across the mailboxes a workspace has registered, from one view. With more than one mailbox, All inboxes merges them newest-first.
- **Agent-drafted mail with a human approval queue.** Agents stage drafts, cleanup batches and mail-rule notices in an approval inbox. A reviewer inspects the exact draft or staged action, approves and sends or runs it, rejects it, and can leave an audit note.
- **Policy-controlled autonomy.** Each agent is one of three levels (draft-only, approve-to-send, autonomous-audited). New agents start at the middle level. Internal mail can send on its own at that level; anything with an external recipient waits for a human. At the top level a routine external reply may send without approval when the send guard is enabled: an in-thread reply to an inbound message, all external recipients already trusted, no attachments, at most five external recipients. Those sends are audited, and a per-agent rule can still hold every external send. One agent, or the whole fleet, can be paused.
- **Managed sending identities.** Register human, agent or shared mailboxes as first-class workspace records and bind agents to the identities they may use. A provisioning policy controls who may create or change them.
- **Connect your existing mail.** Link Gmail or Microsoft 365 accounts so their mail appears in the same inbox and can be sent from. The self-host profile ships without a mail engine, so mailbox reads are empty and sends are recorded as failed until you point it at one (Apache James or the Stalwart adapter).
- **MCP-native for agents.** A stateless MCP Streamable HTTP endpoint at `/api/v1/mcp` lets MCP clients and suite agents read mail, triage it, compose and work the approval queue, using Bearer credentials (a Keycloak access token, a local session JWT, or a scoped personal access token). The catalog in this repo lists 85 tools.
- **Review-only insights.** An optional FastAPI cleaner service analyzes connected Gmail or Microsoft 365 inbox metadata and headers for patterns, unread volume and senders. Recommendations stay behind the approval gate and never send mail on their own.
- **Multi-tenant by default.** Workspace tenancy is on by default: server-side authorization scopes every request to the caller's workspace membership, and PostgreSQL row-level security enforces the boundary in the database.

## Part of Unicorn Commander

Email-Ops is one app of an open-source suite: Unicorn Commander, Unicorn Stable, Accounting-Ops, Contact-Ops, Customer-Ops, Email-Ops, Project-Ops and Meeting-Ops. The apps share one sign-in (Keycloak), work with AI agents through MCP, and address each other by workspace id instead of copying data around. Customer-Ops and the other suite apps can work with mail through Email-Ops' MCP contract, inside the caller's permitted workspace, without running a second mail server.

## Run it yourself

Requires Docker with Compose, `curl` and `openssl`. `jq` is also needed for the optional personal access token step below.

```bash
git clone https://github.com/Unicorn-Commander/Email-Ops.git
cd Email-Ops
cp .env.selfhost.example .env.selfhost

export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export APP_DB_PASSWORD="$(openssl rand -hex 24)"
export JWT_SECRET="$(openssl rand -hex 32)"
export BOOTSTRAP_ADMIN_EMAIL=admin@example.test
export BOOTSTRAP_ADMIN_PASSWORD="$(openssl rand -hex 24)"

# Exported shell variables override the CHANGE_ME placeholders in .env.selfhost
# (shell env wins over --env-file).

docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml up -d --build
curl -fsS http://127.0.0.1:3231/api/v1/health/ready
```

Open `http://127.0.0.1:3000`, choose Sign in, and sign in with the bootstrap email and password you exported above. The profile starts PostgreSQL 16, a one-shot schema migration, a role bootstrap that sets the runtime role password, the NestJS API on port 3231, and the frontend on port 3000.

The example file sets `UC_ENTITLEMENT_MODE=open`, so a missing SKU is allowed and a warning is logged. Hosted SSO, `MAIL_ENGINE`, Postmark and the Cleaner Engine are left unconfigured on purpose: the approval and tenancy surfaces work without provider credentials, but mailbox reads stay empty and sends are recorded as failed until you add an engine.

To create a least-privilege credential for an MCP client, mint a personal access token through the local API after signing in. The plaintext is returned once; store it in your client, never in the repo:

```bash
export EMAIL_OPS_ADMIN_JWT="$({
  curl -fsS -X POST http://127.0.0.1:3231/api/v1/auth/local/login \
    -H 'Content-Type: application/json' \
    -d "{\"email\":\"${BOOTSTRAP_ADMIN_EMAIL}\",\"password\":\"${BOOTSTRAP_ADMIN_PASSWORD}\"}"
} | jq -er '.access_token')"

curl -fsS -X POST http://127.0.0.1:3231/api/v1/auth/pats \
  -H "Authorization: Bearer ${EMAIL_OPS_ADMIN_JWT}" \
  -H 'Content-Type: application/json' \
  -d '{"name":"selfhost-agent","scopes":["mail:read"]}'

unset EMAIL_OPS_ADMIN_JWT BOOTSTRAP_ADMIN_PASSWORD JWT_SECRET POSTGRES_PASSWORD APP_DB_PASSWORD
```

Minted personal access tokens use the `eo_pat_` prefix, require `scopes`, keep the 90-day default expiry when `expires_in_days` is omitted (365 is the maximum), and cannot mint, list or revoke another token.

The templates that list every variable are [`.env.selfhost.example`](.env.selfhost.example), [`backend/.env.example`](backend/.env.example), [`frontend/.env.example`](frontend/.env.example) and [`cleaner-engine/.env.example`](cleaner-engine/.env.example). The important names: `POSTGRES_PASSWORD`, `APP_DB_PASSWORD`, `DATABASE_URL`, `ADMIN_DATABASE_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`, `EMAIL_OPS_TENANCY_ENABLED`, `DEFAULT_WORKSPACE_ID`, `UC_ENTITLEMENT_MODE`, `KEYCLOAK_URL`, `MAIL_ENGINE`, `POSTMARK_SERVER_TOKEN`, `CLEANER_ENGINE_URL`, `CONNECTED_ACCOUNT_ENC_KEY`. Names only, never values.

## Multi-user and multi-tenant

A workspace is the tenancy boundary. Memberships carry roles that rank viewer, member, manager, admin, owner. Every request is resolved to a workspace membership before it runs, and the API sets a workspace id on the database transaction so row-level security policies apply to that workspace only.

- **Row-level security.** The schema creates `email_ops_owner` (bypasses RLS, not a login), `email_ops_app` (the runtime login, cannot bypass RLS), plus audit and read-only roles. A `workspace_isolation` policy on the tenant tables keeps each workspace's rows invisible to the others while the app connects as `email_ops_app`.
- **Member grants.** A member sees and acts only through the human mailboxes they own, the shared or agent mailboxes granted to them, and the agents granted to them. An owner or admin manages grants. A removed member keeps no grants: removal stamps the membership revoked, deletes the member's mailbox and agent grants, revokes their pending invitations and personal access tokens in the same transaction, and a scheduled send whose creator is no longer an active member is cancelled.
- **Scoped agents.** Agents are workspace records with their own mailbox bindings, autonomy level and pause state. MCP calls run as the authenticated caller inside that caller's workspace boundary, whether the caller is a person, an agent token, or a suite service.

## Hosted version

Hosted by Magic Unicorn at https://unicorncommander.ai.

## Contributing

Development notes, local commands and CI layout live in [CONTRIBUTING.md](CONTRIBUTING.md). CI runs the backend (lint, typecheck, hermetic unit tests, integration tests against PostgreSQL 16), the cleaner engine (pytest) and the frontend (lint, component tests, build) as separate jobs.

## Security

Report security issues as described in [SECURITY.md](SECURITY.md) (GitHub private vulnerability reporting). Do not open a public issue with credentials, tokens, private mail content, or an exploit that is still usable. The API applies Helmet and request throttling; the frontend configures content security policy, HSTS and related security headers.

## Licence

Email-Ops is licensed under the Apache License 2.0 (see [LICENSE](LICENSE)). You can use, change and redistribute it, including commercially, under its terms. Copyright 2026 Magic Unicorn Unconventional Technology & Stuff Inc. (see [NOTICE](NOTICE)). "Magic Unicorn", "Unicorn Commander" and the app names and logos are trademarks; see [TRADEMARKS.md](TRADEMARKS.md).
