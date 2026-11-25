# Agent send guard

Email-Ops keeps the existing workspace/RLS and idempotency boundaries. A compose
retry remains idempotent on `(workspace_id, external_source, external_ref)`.

## Approval authority

Agent-inbox approval is a member review action. Viewer accounts cannot approve or
reject. A human may approve any pending email that the mailbox fence permits. A
human principal is never blocked by the agent send-kit guard. An agent principal
(federation actor or PAT caller) cannot approve an agent-drafted message to an
external domain when that domain is neither a verified workspace domain nor a
trusted correspondent. The refusal is HTTP/MCP 403, carries a machine-readable
`reason`, and leaves the item pending.

An active [standing campaign approval](STANDING-APPROVALS.md) can authorize a
matching template and sender for new recipients within human-approved limits.
Otherwise, the exception is a `kit_id` attached at compose time. The lifecycle is deliberately
agent-first and human-visible:

1. The agent calls `propose_send_kit` with a short `title` and the complete kit
   definition. Email-Ops builds the definition, lower-cases and retains the
   recipient addresses for review, derives `recipientHashes`, and returns the
   `template_sha256`. The row is `PROPOSED`; it cannot authorize a send.
2. The owner opens the Agent Inbox's **Send kits** section. The screen shows the
   sender, subjects, exact template, highlighted placeholders, optional lines,
   recipient list, cap, expiry, note, and the first 12 hash characters.
3. The human approves by sending only `kit_id` and the full displayed hash, or
   rejects with an optional note. The server refuses a changed hash, a non-
   `PROPOSED` row, or an expired proposal. Only `APPROVED` and unexpired kits
   pass the agent send guard.

The L1b full-definition `approve_send_kit` form remains accepted for compatibility.
It can create a legacy `APPROVED` row when no proposal exists, but it cannot change
an existing approved kit. The request contains `body_template`, optional
`placeholder_rules`, `optional_lines`, `subjects`, `recipients`, `from_address`,
`cap_per_day`, `expires_at`, and `template_sha256`. The server lower-cases and
retains each recipient address and hashes it for the guard. It computes
`template_sha256` over this canonical JSON object, in this property order, with
`recipientHashes` sorted:

```json
{
  "bodyTemplate": "...",
  "placeholderRules": { "first_name": "...", "token": "..." },
  "optionalLines": [],
  "subjects": ["..."],
  "recipientHashes": ["..."],
  "fromAddress": "...",
  "capPerDay": 25
}
```

Approval is refused if the supplied hash does not match the stored proposal or
server-computed legacy definition. By default `{first_name}` accepts a Unicode name up to 40 characters
and `{token}` accepts exactly 16 lower-case hexadecimal characters. The body is
matched as one anchored regular expression after CRLF-to-LF normalization; the
guard escapes literal text and substitutes each placeholder rule. A kit also
requires the staged sender, one To recipient, no Cc/Bcc, no attachments, an
allowed subject, a recipient hash in the kit, and fewer than `cap_per_day`
messages sent during the current America/New_York calendar day.

### Worked personalised wave

The agent first proposes this three-line template (line numbers are zero-based) for
two recipients:

```json
{
  "kit_id": "welcome-wave-2026-09",
  "title": "September secure-link welcome wave",
  "body_template": "{first_name},\n\nYour secure link: {token}",
  "optional_lines": [0],
  "subjects": ["Your secure link"],
  "recipients": ["alice@example.com", "bob@example.com"],
  "from_address": "outreach@example.org",
  "cap_per_day": 25,
  "expires_at": "2026-10-01T00:00:00Z",
  "note": "Use only the approved secure-link copy.",
  "template_sha256": "<server returns this after propose_send_kit>"
}
```

The server returns `state: "PROPOSED"`, the two lower-cased `recipients`, and a
full hash such as `<full template hash>`. The owner sees `September secure-link
welcome wave` in Agent Inbox, expands the recipient list, checks the highlighted
`{first_name}` and `{token}` chips, and clicks Approve. The browser sends:

```json
{
  "kit_id": "welcome-wave-2026-09",
  "template_sha256": "<full template hash>"
}
```

The row becomes `APPROVED`. For Alice, the staged body may be `Ana,\n\nYour secure link: 0123456789abcdef`.
When no name is known, line 0 and its following blank line are omitted, so the
body is `Your secure link: 0123456789abcdef`. Alice and Bob are retained for the
human review and their recipient hashes authorize only those addresses. Each
message must still use the approved sender and subject and consumes one of the 25
daily sends. A different hash, a `PROPOSED`/`REJECTED` kit, or an expired kit
returns `kit_not_approved`, `kit_rejected`, or `kit_expired` respectively.

Trust learning is opt-in. `trust_recipients` defaults to false; only an explicit
true learns recipients for future autonomous replies. Rejection never learns.

## Deferred sends

`mode=draft` may include `send_at`. It must be an ISO-8601 timestamp at least five
minutes and no more than fourteen days in the future. The inbox item remains
`pending`, exposes `sends_at`, and is cancellable with reject/Skip before the
timestamp. The existing scheduling worker claims due items and sends them through
the same approval/send lane. Rejected items are not eligible.

## Attachments

Compose accepts `{documentId}` for an Email-Ops-stored document readable through
the selected mailbox, or `{filename, contentType, contentBase64}` for inline
bytes. The legacy snake-case and uploaded `blob_id` forms remain compatible.
Defaults are at most five files, 10 MiB per file, 20 MiB decoded total, and
`pdf`, `png`, `jpg`, `txt`, `csv`, `md`, `docx`, and `xlsx`; these are configurable
with `EMAIL_OPS_ATTACHMENT_MAX_FILES`,
`EMAIL_OPS_ATTACHMENT_MAX_FILE_BYTES`,
`EMAIL_OPS_ATTACHMENT_MAX_TOTAL_BYTES`, and
`EMAIL_OPS_ATTACHMENT_ALLOWED_TYPES`. Attachment names, sizes, and MIME types
are exposed in the agent inbox before approval. Gmail/Graph and Postmark receive
inline provider attachments; James uses its JMAP blob lane. A configured lane
that cannot carry the requested form refuses compose before staging or sending.

## Operations

The existing additive storage is reused: `EmailMessage.attachments` retains the
staged metadata/content and `OutboundAttachment` stores RLS-fenced external
document bytes. No new migration is required for this change. The normal
your-host steps remain:

```sh
cd backend
npx prisma migrate deploy
npm run prisma:generate
```

Ensure the normal scheduling worker is enabled (the default is a 30-second sweep;
`SCHEDULING_WORKER_DISABLED=true` disables it). The frontend already has the
agent-inbox review surface; this API adds `sends_at` and attachment metadata for
the UI badge/Skip treatment.

## Workspace daily send cap (EO-ABUSE-1b)

Every send that leaves through `compose mode=send` (REST and MCP) or agent-inbox
approval is counted against one per-workspace rolling 24 h recipient cap,
`EO_WORKSPACE_DAILY_SEND_CAP` (default `500` when unset, `0` = no cap). Recipients
are counted (to + cc + bcc, de-duplicated within a message), not messages. The
count and the insert/claim run in one transaction behind a per-workspace advisory
lock, so concurrent sends cannot overshoot. Over the cap the call fails with HTTP
429 and code `workspace_daily_send_cap_exceeded`; nothing is sent and no row is
written. A due scheduled send or deferred agent draft held by the cap keeps its
row and is retried later (30 min, doubling to 6 h). The 500 default has not been
measured against production per-workspace volume. The kit `cap_per_day` guard is
separate and unchanged.

Not counted: mail-rule forwards (destination limited to a workspace-owned
target) and native unsubscribe mailto requests (bounded by the approved batch).

## Kit placeholder rules (EO-ABUSE-1a, EO-ABUSE-2)

A `placeholder_rules` entry is limited to literals, `.`, character classes,
`\d \w \s` (and negations), `\p{..}`, and a `?` or bounded `{m,n}` (n <= 200)
quantifier on one atom: no groups, alternation, anchors, backreferences,
lookarounds, or `*`/`+`. A template may use at most 64 placeholders. The body is
matched by a linear-time matcher (no backtracking), but linear is not free: cost is
bounded only by the budgets below, so those budgets are the limits, not the matcher.
An agent body longer than 20,000 UTF-16 units is a no-match before any matching.

EO-ABUSE-2 adds exactly one more form: a single top-level group of a bounded
literal alternation, `(lit1|lit2|...)`, alone or between literal prefix/suffix as
above. Grammar: 2 to 32 alternatives; each alternative 1 to 64 characters of ASCII
letters, digits, space and `, . - ' & /` only (a `.` is a literal dot here, not a
wildcard); no nested group, no second group, no quantifier on the group, no other
metacharacter, no empty alternative; the whole rule at most 1024 characters. The
long allowance is granted on the parsed shape (a rule that parses with one alternation
group), not on a `(` in the text: any other rule stays at 200 stored / 64 new, so
`\(` or `[(]` buys nothing. It matches by exact literal membership
(one linear scan per alternative, never a backtracking regex), and each alternative
counts as one atom against the 400-atom budget. Example:
`(California|Connecticut|New York|Oregon)`. Everything else stays refused. New input
is still capped at 2 KB of rules in total. MCP `placeholder_rules` input (propose
tools and the manifest) follows the same limits: a source up to 1024 characters is
accepted at the edge and the exact 64 / 1024 rule is then applied.

EO-ABUSE-2 F9 adds one more form, for thousands-separated numbers: a group whose body
is ONE literal character (letters, digits, space, `, . - ' & /`) followed by ONE
character class (`[..]`, `\d`, `\w`, `\s`) with an exact count `{n}` (1..16), repeated by
`*` (meaning `{0,8}`) or `{0,k}` (k 1..8): `[0-9]{1,3}(,[0-9]{3})*` matches `1`,
`999`, `1,000`, `22,364` and refuses `1,00`, `1,0000`, `,123`. The literal must not be a
member of the class (`(,[0-9,]{3})*` is refused), so iterations cannot overlap; no
nested group, no `+`, no quantifier on anything inside. It is matched by k x (n + 1)
linear passes in the position-set matcher and counted that way against the atom
budget. A rule holds at most one group of either form.

Rule input is small by construction (round 5): at most 32 rules, each source at most
64 characters, 2 KB in total; a rule the template does not reference is refused; at
most 16 distinct variable-width atoms and 64 distinct atoms in one kit; at most 400
expanded atoms; a template whose minimum width exceeds the 20,000-char body cap is
refused. Widths and the body cap both count UTF-16 units. The size limits (rule count,
source length, bytes, unused rules) apply to NEW input only: a stored kit or standing
approval is never refused by them (it re-validates with `allowUnusedRules`), while the
evaluation budgets (atoms, distinct sources, body cap) still apply to it. A placeholder
used only in a subject counts as used. All of this runs at build/approve time (the kit is compiled when built) and
again at evaluation, where a stored kit that fails fails closed. The standing-request
DTO checks rule-map size before anything compiles.

If the per-workspace send-cap lock cannot be taken within 5 s the call fails with 503
`workspace_send_cap_lock_timeout`; nothing is counted. The scheduler retries that row
next tick with no backoff bump.
