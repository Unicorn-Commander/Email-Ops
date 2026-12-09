# EO-UNSUB-CATEGORY-1: product opt-out that never stops service mail

Status: design proposal. Docs only. No code, migration, CI or setting changes.
Task: 771ae9b1. Origin: PO d005275b (Kit, FINISHER-231), found by Perry (General Counsel) while drafting Privacy Policy 1.1.
All file:line references are at this repo's `main` (ddf7015). Paths are under `backend/` unless noted.

## 0. The problem in three sentences

Perry's draft policy says every product email tells you how to unsubscribe, and that unsubscribing does not stop service messages (receipts, notices of changes, security notices).
Today there is one kind of block. Any row in `suppressed_recipients` stops every email a workspace sends to that address (`src/unsubscribe/suppression.service.ts:331-349`).
So a product opt-out would also silence receipts and security notices, and the promise would be false the other way.

## 1. What exists today (part a)

Short version: more exists than the policy needs. The one-click machinery is built, but only for send kits, only on one mail lane, with one global block, no body link, and a reply path that nothing reads.

### 1.1 Where a suppression or opt-out is WRITTEN

All rows live in `suppressed_recipients` (`prisma/schema.prisma:1132-1146`). Key is `(workspaceId, email)` (`:1143`), so one row per address per workspace. Reasons are `UNSUBSCRIBED, BOUNCED, COMPLAINT, MANUAL` (`:386-391`). Table is workspace-scoped with row level security (`prisma/migrations/20261105025800_suppressed_recipients/migration.sql`).

| Writer | file:line | Scope | What it writes | Blocks |
|---|---|---|---|---|
| Hard bounce sweep (REST `POST /workspaces/:id/suppressions/sweep-bounces`, MCP sweep tool) | `src/unsubscribe/suppression.service.ts:156`, upsert `:217`; REST `src/unsubscribe/unsubscribe.controller.ts:145`; MCP `src/mcp/mcp.tools.ts:1597` | workspace | `BOUNCED`, source `dsn:<id>`, only for 5.1.x DSNs (`:287,316-321`). Upsert OVERWRITES the reason of an existing row. | everything to that address |
| `suppress_recipient` (REST `POST /suppressions`, MCP) | `src/unsubscribe/suppression.service.ts:115`, upsert `:124`; REST `unsubscribe.controller.ts:164`; MCP `src/mcp/mcp.service.ts:1282`, `mcp.tools.ts:1583` | workspace | `MANUAL`. Upsert overwrites the reason. | everything |
| One-click unsubscribe consume | `suppression.service.ts:416`, upsert `:428` | workspace | `UNSUBSCRIBED`, source = kit id or message id. Upsert overwrites an existing `BOUNCED` or `MANUAL` reason with `UNSUBSCRIBED`. | everything (this is the bug the policy would hit) |
| Remove a suppression (human only) | `suppression.service.ts:143`; REST `unsubscribe.controller.ts:181-182` (`@HumanSessionOnly`) | workspace | deletes the row | n/a |
| Inbound "unsubscribe" reply | NONE. `src/inbound/`, `src/agent-reply/`, `src/mail-rules/` have no unsubscribe handling. | n/a | n/a | n/a |
| Postmark `SpamComplaint` / `SubscriptionChange` webhook | `src/webhooks/postmark.types.ts:105,168-180` | n/a | engagement event only. Nothing writes `COMPLAINT`. | nothing |
| Cleaner "unsubscribe_sender" | `src/email/email.service.ts:3829,3996-4003`; `src/email/native-unsubscribe.ts`; `cleaner-engine/cleanup/unsubscribe.py` | n/a | NOT a suppression. It unsubscribes the user from THIRD PARTY senders by calling their List-Unsubscribe URL or mailto. | nothing in our list |

Note the `mailto:` in our own List-Unsubscribe header (`suppression.service.ts:391`) is advertised, but no code reads an inbound message with subject "unsubscribe". A recipient who uses it gets an ordinary inbound mail.

### 1.2 Where a suppression is CHECKED before a send

All checks call the same lookup, `findSuppressedInTx` (`suppression.service.ts:331`): any row for any recipient in the workspace blocks. No category, no scope.

| Send path | file:line | Check | Result when hit |
|---|---|---|---|
| Compose send, draft, reply, scheduled draft, kit send (one front door `composeEmail`) | `src/email/email.service.ts:2249` (`assertRecipientsNotSuppressed`; To, Cc, Bcc) | first outbound decision, phase 1 | 403 `recipient_suppressed` |
| Scheduled send (replay at send time) | `src/scheduling/scheduling.service.ts:761` calls `composeEmail`, so it hits `:2249` | at send time | refused |
| Agent-inbox bulk approve | `email.service.ts:4188` | per item; clears `sendAt`, marks the item | item `refused` |
| Agent-inbox single approve | `email.service.ts:4699` | before body-hash and send | item returned to pending, kind `suppressed` |
| Send kits | no separate check; kit sends go through `composeEmail` (`:2249`) and approve (`:4699`) | same as above | same |
| Agent auto-reply | `src/agent-reply/agent-reply.service.ts:312` (reads the table directly) | before the LLM turn | `skipped`, reason `recipient_suppressed` |
| Mail rule FORWARD_COPY | `src/mail-rules/mail-rules.service.ts:612` | destination only | `forward skipped: destination suppressed` |
| Direct SMTP submission to James (desktop or phone client set up from autoconfig). UNCHECKED | `src/mailbox-accounts/device-config.service.ts:80-87` hands out `JAMES_SMTP_HOST:587` (STARTTLS); served by `mail-autoconfig.controller.ts:38` and `mailbox-accounts.service.ts` | none. Mail never passes `composeEmail`, so no suppression check, no category, no footer, no headers | sends |
| Out-of-office auto-reply (James VacationResponse) | `src/mailbox-accounts/mail-vacation.service.ts` | none. It is a reply, so it is `SERVICE` (2.2). Listed so nobody puts promotional text in it | sends |
| Cleaner native unsubscribe mailto/HTTP | `src/email/native-unsubscribe.ts` | none (grep: no suppression use) | sends |
| Cleaner (cleaner-engine) | `cleaner-engine/` | none; it sends no workspace mail | n/a |

Two side effects to carry into the design:

- Agent auto-reply to a sender who opted out is skipped (`agent-reply.service.ts:311-367`). A person who unsubscribes from product mail and then writes to support would get no automatic reply. That reply is service mail.
- Mail rule forwards to a suppressed destination are skipped (`mail-rules.service.ts:612`).

### 1.3 What a send carries today

- `ComposeInput` has `kitId` but no category (`src/email/email.types.ts:153,203`).
- List-Unsubscribe and List-Unsubscribe-Post headers are built ONLY when `kitId` is set (`email.service.ts:2708`, approve path `:4993`; headers attached `:2757-2761`, `:5115-5120`). Non-kit mail never carries them.
- Header content: `<https URL>, <mailto:sender?subject=unsubscribe>` and `List-Unsubscribe=One-Click` (`suppression.service.ts:390-393`).
- The headers ride the James/Stalwart lane only. The Gmail, Graph and external IMAP lane forwards only the `Message-ID` header (`email.service.ts:7316-7335`). Product mail from a connected Gmail or M365 mailbox gets no unsubscribe headers.
- No visible unsubscribe link is added to the body. The transparency footer is even skipped for kit sends (`email.service.ts:2644`).
- Every send is stamped `transactional: mailbox?.postmarkLane ?? true` (`email.service.ts:2743,5115`). There is no per-category mail stream.
- Token: 32 random bytes, base64url, only the SHA-256 is stored (`suppression.service.ts:382-383`; table `unsubscribe_tokens`, `schema.prisma:1148-1166`). No expiry column. Single use (`usedAt`).
- Public route: `@Public() @Controller('u')` with `@Throttle` short 5/min, long 30/hr, ip 30/min (`unsubscribe.controller.ts:71-77`). `GET /u/:token` shows a confirm page and does not consume (`:81-94`). `POST /u/:token` with `List-Unsubscribe=One-Click` consumes and returns 204 (`:96-116`; 204 at `:108`). A second use gets 404 (`suppression.service.ts:416-419`). The confirm page says "stop future campaign email" (`unsubscribe.controller.ts:63-68`).
- The route is listed in the default-deny guard spec (`src/auth/guards/default-deny.guard.spec.ts:99-100`) and sits under the global prefix (`src/main.ts:94`). The link host is `FRONTEND_URL` (`suppression.service.ts:373-381`).

## 2. Category on every send (part b)

### 2.1 Smallest change

Add one field, `category: 'SERVICE' | 'PRODUCT' | 'UNSPECIFIED'`, to the compose path and store it on the message. `UNSPECIFIED` is what a send carries when nobody said anything. The opt-out check treats it exactly like `PRODUCT` (3.3). The transport side product rules (footer, token, one recipient, lane and stream refusal, 4.1) apply only to an explicit `PRODUCT` and to kit sends.

1. `ComposeInput` gets `category?: 'SERVICE' | 'PRODUCT'` (a caller cannot send `UNSPECIFIED`; it is stored when the field is absent) (next to `kitId`, `email.types.ts:203`).
2. `EmailMessage` gets a column `category` (additive, NOT NULL, default `UNSPECIFIED`) and `categorySource` text (`caller`, `kit`, `default`, `reply`). The category is persisted because scheduled sends and agent-inbox approvals replay a STORED message (`scheduling.service.ts:761`, `email.service.ts:4188,4699`). They must read the stored category, never recompute it.
3. One new function replaces the five lookups in 1.2: `findBlockingSuppression(tx, workspaceId, recipients, category)` in `suppression.service.ts`. `findSuppressedInTx` stays as a thin wrapper that calls it with `PRODUCT` so nothing else changes meaning. `UNSPECIFIED` is passed as `PRODUCT` to the lookup.

### 2.2 Who sets it

| Source | Category | Rule |
|---|---|---|
| Send kit (`AgentSendKit`, `schema.prisma:1094`) | kit column `category`, default `PRODUCT` (explicit) | A kit send inherits the kit's category. A caller cannot override a kit to `SERVICE`. |
| Caller via `compose_email` | the `category` argument; omitted stores `UNSPECIFIED` | `SERVICE` is accepted only from trusted sources (the same allow list as `trustedComposeSources`, `email.service.ts:518,2207`). From any other caller `SERVICE` is refused with a clear error, not downgraded silently. |
| Webmail, new compose | `UNSPECIFIED` | Opt-out check treats it as `PRODUCT`. No footer, no token, no lane or stream refusal, so ordinary one-to-one mail works as today. Staff can mark a one-off service notice. |
| Webmail or agent reply to a message the recipient sent us | `SERVICE` for THAT recipient only, derived server side (`categorySource = reply`) | Derived only when the reply's In-Reply-To is an inbound message from that same recipient AND that message is no more than 30 days old. A years-old thread does not qualify. Derived per recipient: every other To, Cc or Bcc address is checked as `PRODUCT`. An explicit caller or kit `PRODUCT` always wins over derivation. A caller cannot claim `SERVICE` this way. Out-of-office replies are `SERVICE` by the same rule. |
| Mail rule forward to the user's own destination | `SERVICE` | User-configured forwarding of their own mail. Hard blocks still apply. |
| Mailbox default | none in v1 | A mailbox mixes both kinds of mail. Rejected as too coarse. |

### 2.3 The safe default

A missing category is stored as `UNSPECIFIED`, and the opt-out check treats it as `PRODUCT`. So a missing category never lets product mail through an opt-out. Argument:

- The two mistakes are not equal. Product labelled as service gets through a product opt-out silently: a CAN-SPAM problem and a false policy promise, and nobody sees it. Service labelled as product is refused with a visible 403 `recipient_suppressed`, and the caller fixes it by sending `category: SERVICE`. The loud failure is the safe one.
- It changes nothing today. Every existing caller sends no category and gets `UNSPECIFIED`. Today any suppression blocks it. With `UNSPECIFIED` it is blocked by exactly the same rows as now (hard bounce, complaint, manual, and legacy unsubscribe rows). It gets no footer, no token, and no lane, stream or recipient count rule, so webmail, Gmail and M365 mailboxes and Cc mail work as before. Those rules start only when a caller or kit says `PRODUCT`.
- It forces the receipt and security senders (Ops-Center, Customer-Ops) to opt in to `SERVICE`, which is the point: someone has to say "this is a receipt".
- The seat's answer 1 (default `PRODUCT`) holds in effect: the default is checked as `PRODUCT`. Only the transport rules are held back from unlabelled mail.
- Stored and validated at the single door (`composeEmail`), so MCP, REST, scheduler and agent-reply all inherit it.

### 2.4 Cross-app callers

Ops-Center and Customer-Ops call `compose_email` over MCP (`src/mcp/mcp.tools.ts:433-456`, wired at `src/mcp/mcp.service.ts:531`, schema in `src/mcp/mcp-manifest.catalog.ts`). Add an optional `category` argument (`"service" | "product"`, case-insensitive, stored upper case) next to `kit_id` (`mcp.tools.ts:451,548`).

- Omitted means `UNSPECIFIED` (checked as `PRODUCT`).
- The verified federation identity (`composeCaller`, `mcp.tools.ts` `verifiedSource`) is what the trusted-source check uses, never an argument.
- Customer-Ops receipts, Ops-Center security and account notices, and notices of changes pass `service`. Newsletters, plan and product announcements and campaigns MUST pass `product` (or use a kit). Passing nothing is not allowed for them: it means `UNSPECIFIED`, which gets no footer and no headers.
- The category and its source are written to the audit feed so Perry can sample them.
- Mixed mail (a receipt with an upsell) is `PRODUCT`. See open question 3.

## 3. Opt-out per category (part c)

### 3.1 Data shape: a new table, not a column

Recommendation: new table `recipient_opt_outs`. Leave `suppressed_recipients` as the "block everything" list.

Why not a `scope` column on the existing row:

1. The key is `(workspaceId, email)`. A person can be bounced and unsubscribed. One row cannot hold both.
2. Every writer today upserts and overwrites `reason` (`suppression.service.ts:124,217,428`). A late unsubscribe would downgrade a `BOUNCED` row to a product-only row and let service mail through to a dead address. A late bounce would erase the record of an opt-out.
3. A human removing a `MANUAL` or `BOUNCED` row (`:143`) would also erase someone's unsubscribe. An opt-out is consent state and must outlive a deliverability fix.

Shape (mirrors `20261105025800_suppressed_recipients`):

```
enum OptOutCategory { PRODUCT }          -- SERVICE is deliberately not a value
table recipient_opt_outs (
  id, workspaceId, email (normalized lower case),
  category OptOutCategory, source text, note text, createdAt,
  unique (workspaceId, email, category)
)
```

`SERVICE` is not an enum value, so service opt-out cannot be stored by accident. The enum can grow (for example a newsletter list) without a schema redesign.

### 3.2 Migration outline (additive only)

1. `CREATE TYPE "OptOutCategory"`; `CREATE TABLE "recipient_opt_outs"` with the unique index, a `workspaceId` index, the FK to `workspaces` (cascade), grants guarded by `pg_roles` checks, `ENABLE` + `FORCE ROW LEVEL SECURITY`, and the `workspace_isolation` policy. Copy the pattern from the 20261105025800 migration.
2. `ALTER TABLE "email_messages" ADD COLUMN "category" ... NOT NULL DEFAULT 'UNSPECIFIED'` and `"categorySource" TEXT`. The column type has the three values `SERVICE`, `PRODUCT`, `UNSPECIFIED`. Every existing row, and so every pending scheduled send and agent-inbox item, becomes `UNSPECIFIED`, so replay after S4 treats it exactly as today (checked as `PRODUCT` for opt-outs, no footer, no stream or lane refusal). Add a `down.sql`.
3. `ALTER TABLE "agent_send_kits" ADD COLUMN "category" ... NOT NULL DEFAULT 'PRODUCT'`.
4. `ALTER TABLE "unsubscribe_tokens" ADD COLUMN "category" ... NOT NULL DEFAULT 'PRODUCT'`.
5. Backfill (separate data step, idempotent): `INSERT INTO recipient_opt_outs ... SELECT ... FROM suppressed_recipients WHERE reason = 'UNSUBSCRIBED' ON CONFLICT DO NOTHING`. Originals are kept.
6. Reads treat a legacy `suppressed_recipients` row with reason `UNSUBSCRIBED` as a product opt-out only. No row is deleted or altered. Nothing is dropped.

No existing column, index or constraint changes.

### 3.3 The rule

`findBlockingSuppression(tx, ws, recipients, category)` returns the first blocker:

| State of the address | PRODUCT or UNSPECIFIED send | SERVICE send |
|---|---|---|
| no rows | delivered | delivered |
| `recipient_opt_outs` PRODUCT row (or legacy `UNSUBSCRIBED` row) | blocked | DELIVERED |
| `suppressed_recipients` `BOUNCED` | blocked | blocked |
| `suppressed_recipients` `COMPLAINT` | blocked | blocked |
| `suppressed_recipients` `MANUAL` | blocked | blocked |
| opt-out AND hard block | blocked | blocked (the hard block wins) |

Writers after the change:

- One-click and reply-unsubscribe write ONLY `recipient_opt_outs`, with `ON CONFLICT DO NOTHING` (idempotent, never touches `suppressed_recipients`).
- Hard bounce sweep and manual suppress keep writing `suppressed_recipients`. They no longer lose to, or overwrite, an opt-out, because opt-outs are in another table. Their own overwrite behaviour is left alone in this design, but a `BOUNCED` row must never be downgraded: keep the existing `MANUAL`/`BOUNCED`/`COMPLAINT` as-is when the new reason is weaker (done in step S3).
- `COMPLAINT` has no writer today (1.1). Step S5 adds one from the Postmark `SpamComplaint` webhook so the rule "a complaint blocks everything" is real, not just an enum value. This is new behaviour and needs Aaron's yes (question 7).
- The agent auto-reply check (`agent-reply.service.ts:312`) becomes category-aware: replies are `SERVICE`, so a product opt-out no longer silences a support reply.

## 4. One-click unsubscribe (part d)

### 4.1 Headers

On every explicit `PRODUCT` send and every kit send (not on `UNSPECIFIED` mail), add:

```
List-Unsubscribe: <https://<FRONTEND_URL host>/api/v1/u/<token>>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

The `mailto:` entry is added only after the reply handler (4.5) ships. Until then it is advertised and dead (1.1), so drop it. RFC 8058 needs only the https URL. Both headers must be covered by DKIM; confirm the signing config lists them before the policy publishes (checked at rollout, not in this PR).

Lane gap: Gmail, Graph and IMAP sends drop custom headers (`email.service.ts:7335`). Either pass the two headers through those providers, or refuse an explicit `PRODUCT` or kit send on those lanes with a clear error. Recommendation: refuse in v1 (small, safe), pass through later.

### 4.1b Transport door refusals and SMTP submission

Refusals at the transport door (stream and SMTP rules apply to explicit `PRODUCT` and kit sends):

- While `POSTMARK_PRODUCT_STREAM` is unset, the send is refused with a clear error (section 7 item 3). It is never sent with `transactional: true` and never falls back to the transactional stream. Today every send is stamped `transactional: mailbox?.postmarkLane ?? true` (`email.service.ts:2743,5115`). The build must make the product branch refuse BEFORE that stamp is computed. Mailboxes with `postmarkLane = false` do not use Postmark. An explicit `PRODUCT` send from one of them goes out on its own lane, which is the Gmail, Graph, IMAP or James lane rules above, so the stream setting does not apply but the lane rule does.
- Direct SMTP submission (1.2) is NOT allowed for `PRODUCT` mail in v1. It cannot be blocked at the app layer because it never reaches `composeEmail`. This goes in the policy gate (4.6) and the operator doc (S7): product mail must be sent through Email-Ops compose, MCP or kits, never from a desktop or phone client. Later step S8 (not needed for v1): enforce at the James layer with a mailet or submission hook that checks `recipient_opt_outs`, so the rule is code and not a rule of conduct.

### 4.2 The URL and the token

What exists is good: an unguessable 256 bit random token, hashed at rest, looked up by hash (`suppression.service.ts:382-383,477-478`). Recommendation: keep this DB-backed opaque token. It is "signed" in the sense that matters: only we can mint one, a guess is infeasible, and it can be revoked. An HMAC token would add key rotation for no gain.

What the token binds (columns on `unsubscribe_tokens`): `workspaceId`, normalized `email`, `messageId`, `kitId`, and the new `category` (always `PRODUCT`). One token per message per recipient (existing unique index, `schema.prisma:1162`). Cc and Bcc recipients get their own tokens too (today only `toAddress` gets one, `email.service.ts:2708-2716`). Each recipient must get a separate send or a per-recipient header, because one header cannot carry several tokens. Recommendation: explicit `PRODUCT` and kit mail is one recipient per message, enforced at compose. `UNSPECIFIED` mail is not limited.

Rules:

- No login. The token is the credential. The route is `@Public()` (`unsubscribe.controller.ts:71`).
- Expiry: none. The link works as long as the token row exists (CAN-SPAM needs 30 days minimum; an old email must still work). Question 8.
- Idempotent and replay safe. Change `consumeOneClick` so a used token still resolves: first call writes the opt-out and sets `usedAt`; every later call returns 204 and writes nothing. Today a replay returns 404 and the confirm page says "link no longer available" (`suppression.service.ts:416-419`), which tells a person who clicked twice that it failed.
- `GET` never changes state (mail scanners prefetch links). Keep that (`unsubscribe.controller.ts:81-94`). Change the page copy: "stop product and marketing email from this sender. You will still get receipts, security notices and notices of changes."
- The page and the 204 reveal nothing about whether an address exists (existing generic 404, keep).
- Writes only `recipient_opt_outs` (3.3), plus the existing engagement event (`suppression.service.ts:440-470`).

### 4.3 Visible link in the body

Headers are not enough for the policy sentence "every such email tells you how to unsubscribe". Add a footer to text and HTML bodies of every explicit `PRODUCT` and kit send: one line with the same https URL and the sentence about service mail. The kit path currently skips footers (`email.service.ts:2644`); the new footer is appended at the same place the transparency footer is, for all product mail. A postal address line is also required by CAN-SPAM (question 5).

### 4.4 Public route and rate limits

Route exists: `GET|POST /api/v1/u/:token`. Today: 5/min and 30/hr per credential tracker, 30/min per IP (`unsubscribe.controller.ts:73-77`).

Risk to test before relying on it: large mailbox providers send one-click POSTs from shared IPs. 30 per minute per IP could return 429 to real unsubscribes during a campaign. Recommendation: keep the strict limits for unknown or used tokens (404 path), and give a valid token a separate, generous per-IP ceiling. The per-token limit stays low (a real token needs one call). I have not measured how `credentialTracker` keys anonymous requests; the first build step must read it and write a test.

### 4.5 Reply with "unsubscribe" (Perry's draft notice, section 13)

Needs an inbound handler. Nothing exists (1.1). Outline:

- Where: the inbound watcher (`src/inbound/inbound-watcher.service.ts`, 60 second sweep, `:61`) classifies new mail. Add a step before triage and before agent-reply drafting.
- Match (strict): subject or first non-quoted line, trimmed and lower cased, equals `unsubscribe`, `stop`, `remove me`, `opt out`. A message that only mentions the word is not a match.
- Bind to the sender: accept a reply that answers any message we sent that address, whatever its category. Section 13 notice is `SERVICE` mail, and a person who replies "unsubscribe" to it must be heard even if they never had product mail. Match In-Reply-To or References to one of our sent Message-IDs. Fall back to any sent `email_messages` row to that address in this workspace. Otherwise do nothing.
- Spoofing: anyone can forge From to unsubscribe someone else. Harm is small (fewer promos), so v1 accepts it only when the Authentication-Results header shows an SPF or DKIM pass. If the header is absent, or shows no pass, nothing is recorded. It records `source = reply:<messageId>`.
- Write `recipient_opt_outs` (idempotent), mark the message handled so agent-reply does not draft an answer, and send no confirmation mail in v1 (avoids backscatter to a forged sender).
- Target time: the next sweep (about a minute). The legal limit is 10 business days.
- The watcher is dormant unless enabled (`inbound-watcher.service.ts:72` and `INBOUND_WATCHER_ENABLED`). The `mailto:` is advertised only for workspaces where it is on.

### 4.6 What must exist before the policy may say "has an unsubscribe link"

All of these, verified in an end to end test against a non-production stack:

1. Category on every send, default `UNSPECIFIED` (checked as `PRODUCT` for opt-outs), stored and replayed (S2).
1b. Every existing product sender is named and confirmed to send `category: product` or to use a kit: the outreach compose callers (outreach.magicunicorn.tech is 2,370 of the 3,000 sends in section 7 item 6, only 343 from kits), newsletters, campaigns, plan and product announcements. Any sender not confirmed stays under the manual rule in 5.1, and the policy sentence waits. This sign-off, with the manual rule in 5.1, is the control for unlabelled product mail. There is no automatic bulk guard: it would refuse ordinary group mail and replayed scheduled sends, which breaks the promise that S1 to S3 change nothing for unlabelled mail.
2. Every explicit `PRODUCT` and kit send path carries a visible footer link AND both headers: compose, schedule, agent-inbox approve, kits. An explicit `PRODUCT` send that cannot get a token is refused at the transport door (S4). SMTP submission is not allowed for `PRODUCT` mail in v1 (4.1b), stated in the policy gate and the operator doc.
3. The product opt-out blocks product mail only; service mail still delivers; hard blocks still win (S1, S3, S5).
4. The public route is reachable on the host written into the link, a real POST returns 204, a replay returns 204, a GET changes nothing (S4).
5. No explicit `PRODUCT` mail leaves on a lane that drops the headers (4.1).
5b. While `POSTMARK_PRODUCT_STREAM` is unset, an explicit `PRODUCT` send is refused and nothing is stamped `transactional: true` (S4).
6. For "reply to unsubscribe": S6 shipped. If it has not shipped, the policy and the footer must not offer it.

## 5. Rollout (part e)

Each step is one batch lane PR. Order matters. S1 to S3 change no visible behaviour for unlabelled mail.

| Step | Scope | Acceptance tests |
|---|---|---|
| S1 | Migration (3.2 items 1 to 4), Prisma models, `OptOutCategory`, pure `isBlocked(category, rows)` and `findBlockingSuppression`. No caller uses it yet. Dogfood only: no step sends mail to a real person, no Postmark account change. | Migration applies on an empty and a populated scratch DB; down migration works; RLS: workspace A cannot read B's opt-outs (copy `suppressions.cross-tenant.spec.ts`); truth table in 3.3 as a unit test, one case per cell. |
| S2 | `category` on `ComposeInput`, `EmailMessage`, kit, MCP `compose_email` arg and manifest. Kit default is `PRODUCT`; omitted on any other send stores `UNSPECIFIED`. `SERVICE` only from trusted sources and kits cannot be overridden. Reply derivation. Audit entry. Dogfood only: no step sends mail to a real person, no Postmark account change. | `SERVICE` from an untrusted PAT is refused. A kit send with `category: SERVICE` in args stays `PRODUCT`. Omitted category on webmail and PAT compose stores `UNSPECIFIED`. A reply to an inbound message from that recipient, 30 days old or less, stores `SERVICE` for that recipient, `categorySource = reply`. A reply to a message older than 30 days stays `UNSPECIFIED`. An explicit or kit `PRODUCT` is never overridden by derivation. A reply with a Cc who never wrote to us checks that Cc as `PRODUCT`. Scheduled and approved sends keep the stored category. A pre-migration `email_messages` row (including a pending scheduled send) replays as `UNSPECIFIED`, not `PRODUCT`. |
| S3 | Replace the five checks with `findBlockingSuppression` using the stored category: `email.service.ts:2249,4188,4699`, `mail-rules.service.ts:612` (`SERVICE`), `agent-reply.service.ts:312` (`SERVICE`). Backfill (3.2 item 5) and legacy `UNSUBSCRIBED` read rule. Also in S3, next to the backfill (moved from S5): consume writes `recipient_opt_outs` only, and weaker reasons never overwrite a stronger `suppressed_recipients` row (`suppression.service.ts:124,217,428`), so no opt-out is erased or downgraded in the window after the backfill. Dogfood only: no step sends mail to a real person, no Postmark account change. | Per path: product opt-out blocks `PRODUCT`, delivers `SERVICE`; `BOUNCED`, `COMPLAINT`, `MANUAL` block both; To, Cc, Bcc all checked; scheduled and bulk approve behave the same; agent-reply answers an opted-out sender; legacy `UNSUBSCRIBED` row blocks `PRODUCT` only. `UNSPECIFIED` is blocked like `PRODUCT`. Click after bounce and bounce after click keep both states. Existing suppression specs still pass. |
| S4 | Headers and footer on every explicit `PRODUCT` and kit send (not `UNSPECIFIED`); token per recipient with `category`; one recipient per explicit `PRODUCT` message; explicit `PRODUCT` refused on lanes that drop headers; explicit `PRODUCT` refused while `POSTMARK_PRODUCT_STREAM` is unset (4.1b); SMTP submission documented as not allowed for `PRODUCT`; replay returns 204; page copy; drop `mailto:` for now; rate limit split (4.4). Dogfood only: no step sends mail to a real person, no Postmark account change. | Header values exact (RFC 8058 pair); footer present in text and HTML; replayed POST 204 and one row; GET changes nothing; unknown token 404; limit test with a valid token from one IP above 30 per minute; Gmail or IMAP explicit `PRODUCT` send refused. With the stream setting unset, an explicit `PRODUCT` and a kit send are refused and nothing is stamped `transactional: true`. Regression: an `UNSPECIFIED` webmail send with a Cc, from a Gmail mailbox, and on the James lane with the stream unset, is NOT refused, has no footer and no token. |
| S5 | Postmark `SpamComplaint` writes `COMPLAINT`. Suppressions page and MCP list show opt-outs and `scope`. Dogfood only: no step sends mail to a real person, no Postmark account change. | Complaint webhook (fixture JSON, no network) writes `COMPLAINT`. Human removal of a `BOUNCED` row leaves the opt-out. |
| S6 | Inbound unsubscribe reply handler (4.5), then add `mailto:` back to the header for enabled workspaces. Dogfood only: no step sends mail to a real person, no Postmark account change. | Strict match table (positive and negative phrases); reply to a `SERVICE` notice records a product opt-out; reply to a product mail records it; reply via In-Reply-To and via the fallback to a sent row; address we never sent anything does nothing; missing Authentication-Results records nothing; idempotent; no agent draft is created; From not in our sends does nothing. |
| S7 | Policy gate: end to end run (no real mail) of 4.6 and a short operator doc (includes: no product mail by SMTP submission). Dogfood only: no step sends mail to a real person, no Postmark account change. | Checklist 4.6 signed off by Aaron. |
| S8 (later, optional) | James layer check of `recipient_opt_outs` on SMTP submission (4.1b). Dogfood only: no step sends mail to a real person, no Postmark account change. | A scratch James submission to an opted-out address is rejected for product mail; a hard blocked address is rejected for all; no network. |

What can ship before the policy publishes: S1 to S6 all can. S4 changes behaviour only for explicit `PRODUCT` and kit sends. `UNSPECIFIED` mail is unchanged. None needs the policy. The policy sentence needs S1 to S5 live (S6 only if the policy mentions replying). Publish after S7.

### 5.1 Interim manual rule (until S3 and S5 are live)

Until the code enforces categories, the system cannot do the right thing alone. Until then:

1. A product opt-out is recorded as a Contact-Ops tag `no-product-email` on the contact (tag name is a proposal; Contact-Ops is outside this repo and I did not inspect it). Source: a reply, a support message, or a person's request. Record within 2 business days (the legal limit is 10).
2. Before ANY product send (newsletter, campaign, plan or product announcement, kit), the sender lists contacts with the tag and removes them from the recipient list by hand. Write the check in the send's runbook or task.
3. Do NOT use `suppress_recipient` for a product opt-out. It blocks every message, including receipts and security notices, so the promise would be false.
4. One-click links on kit sends already exist and write `UNSUBSCRIBED` rows that block everything. Leave those rows in place: they keep product mail off. When a service mail to such an address is refused with `recipient_suppressed`, a human sends it by hand and tells Aaron. Do not delete the row; it is the only record of the opt-out. Also add the tag, so the record survives S3.
5. The manual rule stays in force for any sender not yet labelled `product` (4.6 item 1b), even after S4 is live.
6. Do not publish the "unsubscribing does not stop service messages" sentence before S3 and S5 are live.

## 6. Open questions (part f)

For Aaron:

1. Default category `PRODUCT` when none is given (2.3). Recommendation: yes, in effect: the stored default is `UNSPECIFIED`, and the opt-out check treats it as `PRODUCT` (2.3). Nothing changes today and a missing category never lets product mail through.
2. Who may set `SERVICE` (2.2). Recommendation: trusted compose sources and kits only; replies derived server side; webmail new compose is `UNSPECIFIED` (checked as `PRODUCT`) unless staff mark it.
3. Postmark stream per category. Today everything is sent with `transactional` true (`email.service.ts:2743,5115`). Product mail on the transactional stream risks the stream's reputation, and the provider's own suppression could then block service mail. Recommendation: route `PRODUCT` to a broadcast stream. I did not verify provider behaviour; check before S4.
4. Lanes that drop headers (4.1). Recommendation: refuse `PRODUCT` on Gmail, Graph and IMAP in v1.
5. Add a `COMPLAINT` writer from the `SpamComplaint` webhook (3.3). Recommendation: yes, in S5.
6. Scope of an opt-out: per workspace (as every suppression is today) or per address across workspaces. Recommendation: per workspace. A cross workspace list would leak across tenants and break the isolation model. This needs all Magic Unicorn product mail to send from one workspace; please confirm that is true.
7. Who may remove an opt-out and how a person re-subscribes. Recommendation: only a signed-in human with a note, never an agent; re-subscribe only when the person asks.

For Perry (sent to Perry 12-09; wording pending, no answers yet):

1. Definition lists. Recommendation: `SERVICE` = receipts and invoices, security and sign-in notices, account and billing notices, notices of changes to terms, privacy or service, replies to a message the person sent us. `PRODUCT` = newsletters, campaigns, announcements of products or plans, upsell.
2. Mixed mail (a receipt with an upsell line). Recommendation: treat as `PRODUCT` (CAN-SPAM looks at primary purpose; the safe label is the stricter one), or keep the upsell out of service mail.
3. Token expiry. Recommendation: never expire.
4. Postal address in the footer (CAN-SPAM). Recommendation: put one in the product footer; please give the text.
5. Reply-to-unsubscribe in the notice (section 13). Recommendation: say it only after S6 ships. Until then say "use the unsubscribe link".
6. Timing. Recommendation: promise "within 2 business days"; the build does it in about a minute, the manual rule in 2 business days.
7. Confirmation email after a reply unsubscribe. Recommendation: none in v1 (backscatter to forged senders). The one-click page is the confirmation.

## 7. Seat's working answers (CLFB-1208F-62, 12-09; Aaron may change any)

The launch seat ruled on Aaron's questions 1 to 7 per the recommendations above. Build to these. Aaron may change any of them.

1. Default category is `PRODUCT` in effect: stored as `UNSPECIFIED`, checked as `PRODUCT` for opt-outs (2.3).
2. Only trusted senders and kits may mark `SERVICE`. Replies are derived server side (2.2).
3. Product mail goes to its own Postmark broadcast stream. Creating that stream is an account change and needs Aaron's yes. So build to a named stream setting, `POSTMARK_PRODUCT_STREAM`, and leave it UNSET. While it is unset, a `PRODUCT` send is refused at the transport door with a clear error. It is never silently sent on the transactional stream. No step in section 5 creates the stream.
4. Refuse `PRODUCT` on the Gmail, Graph and IMAP lanes in v1 (4.1).
5. A Postmark `SpamComplaint` writes `COMPLAINT`, a hard block (3.3).
6. Opt-out is per workspace. Confirmed by measurement: Kit counted the Email-Ops database on your-host on 12-09 (about 06:4x ET), messages with status SENT in the last 90 days. Workspace magic-unicorn (id prefix 0190a000) sent 3,000 messages. Of those, 343 came from send kits. Sender domains: outreach.magicunicorn.tech 2,370, magicunicorn.dev 323, magicunicorn.tech 247, gmail.com 59, one other domain 1. The only other sending workspace is a customer workspace with 2 messages. So a per-workspace opt-out covers all our product mail today. If product mail ever sends from a second workspace, revisit this.
7. Only a signed-in human with a note removes an opt-out. Never an agent (3.3).

## 8. Changes in round 3 (review ec7404e8)

| Finding | Where changed |
|---|---|
| H1 SMTP submission bypass | 1.2 (new row), new 4.1b (option b for v1, option a as step S8), 4.6 item 2, S4, S7, S8 |
| H2 default PRODUCT breaks person-to-person mail | 2.1, 2.2, 2.3 (third label `UNSPECIFIED`, true again that it changes nothing today), 3.3 header, 4.1, 4.1b, 4.3, S4 regression test |
| M1 reply to a SERVICE notice ignored | 4.5 bind rule, S6 tests |
| M2 stream refusal not scheduled | 4.1b, 4.6 item 5b, S4 scope and tests, `postmarkLane = false` case |
| M3 reply derivation too broad | 2.2 reply row (30 days, per recipient, explicit PRODUCT wins), S2 tests |
| L1 window between S3 and S5 | S3 (consume and no-downgrade moved here), S5 |
| L2 missing Authentication-Results | 4.5 spoofing rule |
| L3 third-party domain | 7 item 6 anonymised |
| L4 out-of-office sender | 1.2 (new row), 2.2 |

## 9. Changes in round 4 (review ec7404e8, head a363010)

| Finding | Where changed |
|---|---|
| N1 migration default PRODUCT | 3.2 item 2 (`DEFAULT 'UNSPECIFIED'`, existing rows `UNSPECIFIED`), S2 replay test |
| N2 S2 tests contradict | S2 scope and tests (stale phrases removed; kit default stays `PRODUCT`) |
| N3 "product or nothing" | 2.4 (must pass `product`), 4.1b, 4.6 new item 1b, 5.1 item 5, S2 test |
| N4 stale PRODUCT-default wording | 4.6 item 1, 6 Q1 and Q2, 7 item 1; whole file re-read for 'PRODUCT' and 'default' |
| N5 stale S5 pointer | 3.3 writers (now S3) |
| N6 wrong citation | 1.2 SMTP row (`mailbox-accounts.service.ts`) |
| N7 CI not green | Not a doc matter. The push re-runs CI. Merge waits for green. |

## 10. Changes in round 5 (review ec7404e8, head 213af7c)

| Finding | Where changed |
|---|---|
| F1 bulk guard breaks unlabelled group mail and replay | Removed from 2.4, 4.1b, S2 scope and tests, 4.6 item 1b (now says sign-off plus 5.1 is the control), 9 N3 row. Option (b). |
| F2 "slipping out unlabelled" sentence | Removed with the guard. The opt-out is still honoured for unlabelled mail (`UNSPECIFIED` is checked as `PRODUCT`); only footer and headers are missing, and 4.6 item 1b is the control |
| F3 5.1 numbering | 5.1 items now run 1 to 6 in order |
| F4 say "explicit PRODUCT" | 4.6 items 2, 5 and 5b |
