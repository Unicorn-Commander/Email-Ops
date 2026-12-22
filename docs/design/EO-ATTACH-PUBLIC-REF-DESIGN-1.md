# EO-ATTACH-PUBLIC-REF-DESIGN-1: a public attachment reference instead of the engine part id

Status: APPROVED for build, option (b), by the launch seat (CLFT-1217A-449 item 5, 12-21). Docs only. No code, migration, CI or setting changes.
Task: 68494426. Origin: backlog 95dd5b04 (seat CLFT-1217A-361 item 1; Codex Astra's review of Email-Ops #235), filed by Kit (FINISHER-458), 12-21.
All file:line references were re-verified on `main` at 9ff0e4d. Paths are under `backend/` unless noted.
Example people are fictional: Mira (member of workspace W1, mira@example.com) and Sam (member of workspace W2, sam@example.com).

## 1. Where the internal id leaves the server today

The mail engine's part id (a James blobId, or a composite `<messageId>::<attachmentId>` on external lanes) is copied, returned, consumed, and embedded in URLs:

| Step | file:line | What happens |
|---|---|---|
| Copy from the engine | `src/stalwart/james.client.ts:1006-1017` | every James attachment keeps `a.blobId` on `StalwartAttachment` |
| External lanes mint composites | `src/mail-provider/engine-mail-provider.ts:160-164` (`${m.id}::${a.id}`); `src/external-imap/external-imap.provider.ts:223` (`${id}::${p.part}`) | the same leak shape on Gmail/Graph/IMAP |
| Thread detail returns it | `src/email/email.service.ts:8063-8091`, field at `:8082-8088` (`toDetailedMessageView`, wire type `AttachmentView` `src/email/email.types.ts:64-72`, `MessageView.attachments` `:105`). The backlog cited :8078-8084; it moved about 4 lines. | REST and MCP both serialize it |
| REST read | `src/mail/mail.controller.ts:418-436` (`GET :mailboxId/threads/:threadId`) | backlog cited :429-435, correct |
| MCP read 1 | `src/mcp/mcp.tools.ts:423-436` (`listThreadMessages`) | backlog cited :423-435, correct |
| MCP read 2 | `src/mcp/mcp.tools.ts:624-638` (`getThread`); tool text `src/mcp/mcp-manifest.catalog.ts:516` | backlog cited :625-637, correct |
| MCP byte fetch | `src/mcp/mcp.tools.ts:650-665` (`getAttachment` takes `args.blob_id`; cited :659-665, correct); schema `mcp-manifest.catalog.ts:516-536`; `mcp.service.ts:598-610` | the id is the MCP download handle |
| REST download route | `src/mail/mail.controller.ts:668-715` (`GET :mailboxId/blobs/:blobId`) | the id travels in the URL path |
| Agent-inbox detail | `src/email/email.service.ts:6917-6955` (`attachmentsMeta`, `blobId` at `:6921,:6938-6943`; wire type `email.types.ts:388-395`) | a third projection leaks it |
| Frontend downloads | `frontend/components/mail/MessageItem.tsx:84`; `frontend/components/mail/AttachmentList.tsx:175-214`; `frontend/components/agent-inbox/ReviewPanel.tsx:586-599`; `frontend/app/mail/page.tsx:193,872-873,4183`; URL builder `frontend/lib/mailApi.ts:645-685` (types `:86-92,:136-141`; `frontend/lib/api.ts:783-790,:870`) | removing the field alone breaks downloads |
| Scheduled sends echo it | `src/scheduling/scheduling.service.ts:1445,:1567,:1584`; `scheduling.controller.ts:40`; `scheduling.types.ts:49` | outbound echo of an upload the same caller staged |

Out of scope: the OUTBOUND upload lane (`mail.controller.ts:746-764` returns a fresh `blob_id` for a compose, consumed at `mail.controller.ts:834-837,:872-875` and `email.service.ts:1629-1653`). That id refers to bytes the same caller just staged under the same mailbox, never to a received part. This design changes the RECEIVED-attachment read surface only.

## 2. The public reference: option (b), a stateless handle

Pick (b): the client sees `message id + attachment index`, resolved server-side after the mailbox access check. Example: Mira reads thread T7 in mailbox M1 and gets `attachments[i] = { ref: "msg-41:0", name: "invoice.pdf", ... }`; the download is `GET /workspaces/W1/mail/M1/messages/msg-41/attachments/0`.

Why (b) over (a) an opaque stored id:
- No new table, no GC, no id-mapping cache: the handle is derived at read time from a list the projection already builds (`email.service.ts:8082-8088` maps `m.attachments` in order).
- The precedent already ships: the agent-inbox lane downloads by `itemId + index` (`src/agent-inbox/agent-inbox.controller.ts:517-532` resolving through `email.service.ts:6806-6873`), with the numeric-format guard at `agent-inbox.controller.ts:526`.
- Gmail/Graph attachment ids are NOT stable across reads (acknowledged at `mcp.tools.ts:694-698`), so option (a) would store ids that go stale and still need re-resolution; an index into the message structure the client just rendered is stable for the session that uses it.
- A stored opaque id is still a bearer-like secret in URLs and logs; the composite leaks nothing about the engine.

What the download route checks before fetching bytes, in order:
1. Workspace, from the route (`@ResolvedWorkspace`, as `mail.controller.ts:681-686`).
2. Mailbox membership and the private-HUMAN fence, via `resolveMailboxForCaller` (`email.service.ts:1582`, `:2219-2227`) into `mailboxForCallerInTx` (`email.service.ts:625-640`): governed humans get an indistinguishable 404 out of scope, mailbox-scoped PATs the stable 403.
3. The message belongs to that mailbox: resolve `messageId:index` only through a lookup scoped to the resolved mailbox account (sovereign: the by-message part lookup already done per account at `james.client.ts:1492-1500` with `getEmailListById`; external: the provider byte-fetch runs under the mailbox's own credential, `email.service.ts:1584-1592`, so a foreign messageId 404s). Today that third check is only implicit in account scoping; the new route must make it explicit and 404 when the message is not in that mailbox, before any bytes are fetched.

## 3. Switch order (one release per phase, additive first)

1. Server: add `ref` (or a per-attachment download URL) alongside `blob_id` in every read projection of section 1, and add the ref-based download route; the old blob route stays untouched.
2. Clients move: frontend (`MessageItem.tsx:84`, `AttachmentList.tsx:175-204`, `ReviewPanel.tsx:599`, `mailApi.ts:645-685`) and MCP `getAttachment` (`mcp.tools.ts:650-665`, schema `mcp-manifest.catalog.ts:516-536`) switch to the ref; MCP accepts both for one release (add `attachment_ref`, keep `blob_id` optional).
3. Remove: after one full release with the old route answering zero received-attachment traffic (access log or route counter), delete `blob_id` from `AttachmentView` (`email.types.ts:66`), `toDetailedMessageView` (`email.service.ts:8082-8088`), `attachmentsMeta` (`email.service.ts:6921,:6938-6943`), and the composite mint sites (`engine-mail-provider.ts:164`, `external-imap.provider.ts:223`) become internal-only. Keep or narrow the old blob route to the outbound upload lane only.

## 4. Tests (unit/hermetic where possible, no network)

- Nonempty projection test: thread detail via REST, MCP `getThread`/`listThreadMessages`, and agent-inbox detail each answer a message with `attachments.length > 0`, and the serialized response contains no engine part id (no `blob_id` key, no `::` composite, no value equal to the fixture's engine id). Then download each attachment by ref and assert byte equality. The `length > 0` assertion is load-bearing: a silently empty list would pass a pure absence check.
- Cross-workspace 404: Sam (W2) requests `GET /workspaces/W2/mail/<M1-id>/messages/msg-41/attachments/0` where msg-41 lives in Mira's W1 mailbox: expect 404, same indistinguishable shape as `mailboxForCallerInTx` (`email.service.ts:634-636`).
- Format guard: non-integer or negative index 404s before any lookup (mirror `agent-inbox.controller.ts:526`).

## 5. Way back

Every phase is additive until step 3, and step 3 is a one-commit revert: the ref carries no server-side state, so deleting or restoring ref logic can strand no data, and the engine part id stays derivable from the message structure (`james.client.ts:1006-1017`) at any point. Rollback inside phase 2: clients pin the old route while the server keeps it. No migration, no backfill, nothing to un-release.

## Decisions (launch seat CLFT-1217A-449, 12-21)

1. Ref wire shape: a string `ref` field, not a server-built URL; the client composes the download URL with `workspaceId + mailboxId` as it does today (`mailApi.ts:645-659`). MCP `getAttachment` accepts both `blob_id` and `attachment_ref` for exactly one release, then `blob_id` drops from the schema (`mcp-manifest.catalog.ts:536`). The old blob route at phase 3 (delete vs. keep scoped to outbound upload refs) is decided after one release of usage logs.
2. The build must show two things above all else: the explicit "message is in this mailbox" check before any bytes are fetched (section 2, step 3), and the nonempty-projection test (section 4, first bullet, `attachments.length > 0` load-bearing).
3. Class B: the build PR is read by the seat before merge.
