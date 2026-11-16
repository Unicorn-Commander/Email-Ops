/**
 * Backend-bundled copy of the Brigade federation manifest catalog.
 *
 * WHY THIS EXISTS: the canonical catalog is frontend/public/.well-known/mcps.json,
 * served statically by the FRONTEND container. The backend image (see
 * backend/Dockerfile) ships only dist/ + node_modules — it does NOT contain the
 * frontend static file — so the per-environment manifest route (mcp-manifest.controller.ts)
 * needs the catalog bundled into the backend build. This .ts module compiles to
 * dist/ unconditionally (no nest-cli asset config needed).
 *
 * KEEP IN SYNC with the static manifest: mcp-manifest.spec.ts asserts this object
 * deep-equals frontend/public/.well-known/mcps.json (so the two copies can never
 * drift). The controller overrides ONLY mcp_endpoint per-environment at request time.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const MCP_MANIFEST_CATALOG: Record<string, any> = {
  "$schema": "https://brigade.unicorncommander.ai/.well-known/mcps-schema-v1.json",
  "name": "Email-Ops",
  "version": "0.1.0",
  "description": "Privacy-first email cockpit: connected mailboxes, threads, the agent-inbox approval surface, mail triage, conversational provisioning, the Cleaner engine, and an agent-controls-the-UI (AG-UI) surface — over the Apache James mail engine.",
  "mcp_endpoint": "https://email-ops.example.com/api/v1/mcp",
  "tool_namespace": "emailops",
  "auth": {
    "type": "keycloak_jwt",
    "federated_auth": {
      "type": "brigade_jwt",
      "trusted_issuer": "https://brigade.unicorncommander.ai",
      "jwks_url": "https://brigade.unicorncommander.ai/.well-known/jwks.json",
      "expected_audience": "email-ops",
      "signing_algorithm": "RS256"
    }
  },
  "tools": [
    {
      "name": "health",
      "description": "Liveness + configuration check. Returns service status, whether suite tenancy is enabled, and the server time.",
      "input_schema": {
        "type": "object",
        "properties": {},
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "list_my_workspaces",
      "description": "Return the workspaces the calling user is an active member of, with their canonical suite role and which one is the default. Empty when the user has no membership.",
      "input_schema": {
        "type": "object",
        "properties": {
          "_ack": {
            "type": "boolean"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:workspaces"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "email_ops_health",
      "description": "The email operations health + setup report for a workspace: is the mail engine configured, the default mailbox + mailbox count, the approval-queue backlog (pending count + oldest age), failed sends in the last 7 days, and the registered agent fleet (count + how many can send autonomously). Read-only — a Mail-Ops steward calls this to know the setup and run health checks.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "list_agents",
      "description": "List the workspace’s registered agents (the registry): each agent’s stable key, display name, sending mailbox, autonomy level (L0/L1/L2), and how many of its drafts await approval. Read-only — the fleet roster a Mail-Ops steward reads.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:agents"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "pause_agent",
      "description": "Pause one registered agent so its agent-originated writes are refused. Only a workspace OWNER or ADMIN may use this control; the change is audited.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "agent_id": {
            "type": "string"
          }
        },
        "required": [
          "agent_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "admin:provision"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "resume_agent",
      "description": "Resume one registered agent after a pause. Only a workspace OWNER or ADMIN may use this control; the change is audited.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "agent_id": {
            "type": "string"
          }
        },
        "required": [
          "agent_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "admin:provision"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "provision_mailbox",
      "description": "Create a mailbox (human / agent / shared) by talking to an agent. Runs AS the calling user: the workspace provisioning policy is enforced with the user’s own role — so this only does what that user is allowed to. Returns {status:\"created\", mailbox} when applied, or {status:\"pending_approval\", request} when the policy requires an approver (a human approves it in the Mailboxes view). owner_kind AGENT is the higher-trust send-identity path (admin by default). Optional is_default true makes the new mailbox the workspace default through the same transaction that demotes the previous default. When is_default is omitted, the first mailbox in the workspace becomes the default and a later one does not.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "email_address": {
            "type": "string"
          },
          "display_name": {
            "type": "string"
          },
          "owner_kind": {
            "type": "string",
            "enum": [
              "HUMAN",
              "AGENT",
              "SHARED"
            ]
          },
          "owner_key": {
            "type": "string"
          },
          "is_default": {
            "type": "boolean"
          }
        },
        "required": [
          "email_address"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mailboxes"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "provision_agent",
      "description": "Register a new agent (key + display name + autonomy + tier + manager) by talking to an agent. Runs AS the calling user with their role enforced against the provisioning policy. Returns {status:\"created\", agent} or {status:\"pending_approval\", request}. autonomy_level ∈ L0_DRAFT_ONLY|L1_APPROVE_TO_SEND|L2_AUTONOMOUS_AUDIT; tier ∈ EXECUTIVE|DOMAIN_LEAD|MANAGER|SPECIALIST|UNSPECIFIED.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "key": {
            "type": "string"
          },
          "display_name": {
            "type": "string"
          },
          "description": {
            "type": "string"
          },
          "autonomy_level": {
            "type": "string",
            "enum": [
              "L0_DRAFT_ONLY",
              "L1_APPROVE_TO_SEND",
              "L2_AUTONOMOUS_AUDIT"
            ]
          },
          "tier": {
            "type": "string",
            "enum": [
              "EXECUTIVE",
              "DOMAIN_LEAD",
              "MANAGER",
              "SPECIALIST",
              "UNSPECIFIED"
            ]
          },
          "manager_agent_key": {
            "type": "string"
          },
          "mailbox_account_id": {
            "type": "string"
          }
        },
        "required": [
          "key",
          "display_name"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:agents"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "set_disposition",
      "description": "Triage a thread into a folder by talking to an agent: INBOX (un-triage), ARCHIVE, TRASH, or SPAM (junk). Performs the REAL move in the mailbox that owns the thread — James (JMAP) for sovereign mailboxes; provider-side for connected accounts (Graph move to deleteditems/archive/junkemail/inbox for M365, TRASH/SPAM/label edits for Gmail). Runs AS the calling user; only works in a workspace they are a member of. Returns status ok with the disposition when the thread really moved (or the sovereign view reflects it); status failed with a reason when it could NOT be moved — never a fake success.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "thread_id": {
            "type": "string"
          },
          "disposition": {
            "type": "string",
            "enum": [
              "INBOX",
              "ARCHIVE",
              "TRASH",
              "SPAM"
            ]
          }
        },
        "required": [
          "thread_id",
          "disposition"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:triage"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "set_sender_policy",
      "description": "Add/update a sender block (BLOCK) or trust (ALLOW) rule — an exact ADDRESS or a whole DOMAIN. The app enforces it on triage today and feeds it to the mail engine’s inbound spam filter once live (BLOCK → Spam; ALLOW → never-spam). Runs AS the calling user, member-level. Upserts on (scope, pattern).",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "scope": {
            "type": "string",
            "enum": [
              "ADDRESS",
              "DOMAIN"
            ]
          },
          "pattern": {
            "type": "string"
          },
          "kind": {
            "type": "string",
            "enum": [
              "BLOCK",
              "ALLOW"
            ]
          },
          "reason": {
            "type": "string"
          }
        },
        "required": [
          "pattern",
          "kind"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:triage"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "list_threads_with_contact",
      "description": "List the mailbox THREADS with a customer’s contact (the customer-360 email history). Federated from the Apache James mailbox + the workspace’s own outbound SoR rows, deduped by thread. Read-only / viewer-level — does NOT require the dual SKU. Returns { threads: [...] }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "contact_id": {
            "type": "string"
          }
        },
        "required": [
          "contact_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "list_thread_messages",
      "description": "List messages in a thread. Pass mailbox_id from search_mail/list_threads for Gmail/Microsoft or a non-default mailbox. An empty lookup without mailbox_id returns an explicit error. Read-only / viewer-level.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": { "type": "string", "minLength": 1 },
          "thread_id": {
            "type": "string"
          }
        },
        "required": [
          "thread_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "compose_email",
      "description": "Compose an outbound email. mode=send queues delivery now (Apache James, or Postmark for the transactional high-rep lane, or the connected Gmail/Microsoft Graph lane when from_address is a connected mailbox); mode=draft stages it into the AGENT INBOX approval surface (a human approves before it leaves — the safe default for an agent). IDEMPOTENT on (workspace_id, external_source, external_ref): a repeat returns the EXISTING message and queues NO second send. Requires the email-ops entitlement; a CROSS-APP compose (external_source=customer-ops) additionally requires customer-ops. Email-Ops stores no contact record (contact_id is a thin reference) and is the system-of-record for the message it created. SEND IDENTITY: pass from_address to choose which registered mailbox it leaves from; the lane follows the mailbox — Microsoft 365 addresses go out through Microsoft Graph, Gmail through the Gmail API, sovereign domains through Apache James (Postmark for the transactional high-rep lane). Omit from_address to use the agent’s own mailbox or the workspace default, as before. A human caller may not pass from_address for an AGENT mailbox: the call is refused with \"You are not allowed to send as that mailbox.\" The agent-origin path is external_source set to the agent key and no from_address. ATTACHMENTS: optional attachments are either {documentId} for an Email-Ops-stored document the caller may read, or {filename, contentType, contentBase64}. Defaults are at most 5 files, 10 MiB per file, 20 MiB total, and pdf/png/jpg/txt/csv/md/docx/xlsx; EMAIL_OPS_ATTACHMENT_* settings may tighten or extend these. The selected lane must support attachments or compose is refused; supported attachments are retained through Graph, Gmail, Postmark, and James/JMAP. Snake-case fields remain accepted for compatibility. RECIPIENTS: to_address is the back-compat single To; to_addresses (1-50) is the full To list — if both are set, to_address MUST equal the first entry. cc and bcc are 0-50 addresses each; an address may not appear in both To/Cc and Bcc. REPLY INTO A THREAD: pass in_reply_to_thread_id (the thread id from list_threads / search_mail / get_thread for THAT mailbox) AND from_address = that mailbox. On connected Gmail this sets threadId + In-Reply-To/References; on Microsoft 365 it uses Graph createReply / conversationId so Outlook threads it; on sovereign James it sets In-Reply-To/References. reply_all=true (default false) with in_reply_to_thread_id derives To/Cc from the latest message in that thread (everyone except the sending mailbox, matching Outlook Reply-all) then merges any explicit to/cc/bcc. RETURNS the resolved recipient set (to, cc, bcc), the mode actually applied (an unattended send may be downgraded to draft / pending_approval), and thread_id (the provider conversation id on Gmail/M365).",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "contact_id": {
            "type": "string"
          },
          "to_address": {
            "type": "string",
            "minLength": 1,
            "maxLength": 320
          },
          "to_addresses": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 320
            },
            "minItems": 1,
            "maxItems": 50
          },
          "cc": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 3,
              "maxLength": 320
            },
            "maxItems": 50
          },
          "bcc": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 3,
              "maxLength": 320
            },
            "maxItems": 50
          },
          "subject": {
            "type": "string",
            "minLength": 1,
            "maxLength": 500
          },
          "body": {
            "type": "string",
            "minLength": 1,
            "maxLength": 100000
          },
          "mode": {
            "type": "string",
            "enum": [
              "send",
              "draft"
            ]
          },
          "in_reply_to_thread_id": {
            "type": "string",
            "maxLength": 500
          },
          "reply_all": {
            "type": "boolean"
          },
          "external_source": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64
          },
          "external_ref": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256
          },
          "from_address": {
            "type": "string",
            "minLength": 3,
            "maxLength": 320
          },
          "attachments": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "documentId": { "type": "string", "minLength": 1 },
                "document_id": { "type": "string", "minLength": 1 },
                "blobId": { "type": "string", "minLength": 1 },
                "blob_id": { "type": "string", "minLength": 1 },
                "filename": { "type": "string", "minLength": 1 },
                "name": { "type": "string", "minLength": 1 },
                "contentType": { "type": "string", "minLength": 1 },
                "content_type": { "type": "string", "minLength": 1 },
                "type": { "type": "string", "minLength": 1 },
                "contentBase64": { "type": "string", "minLength": 1 },
                "content_base64": { "type": "string", "minLength": 1 },
                "size": { "type": "integer", "minimum": 0 }
              },
              "additionalProperties": false
            },
            "maxItems": 20
          }
        },
        "required": [
          "subject",
          "body",
          "external_source",
          "external_ref"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:email"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "list_threads",
      "description": "List the THREADS in a mailbox folder (inbox/archive/spam/trash/sent/drafts). Pass either mailbox_id or mailbox_address for ONE mailbox (mailbox_id wins when both are passed); omit both for the UNIFIED inbox across every mailbox the caller can read (each thread then carries mailbox_id + mailbox_address). Optional q (full-text), limit (≤200, default 50), offset (paging). Read-only / member-level. Returns { threads, count, folder } — an empty list when the mail engine is dormant (never a 500).",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string"
          },
          "mailbox_address": {
            "type": "string",
            "minLength": 3,
            "maxLength": 320
          },
          "folder": {
            "type": "string",
            "enum": [
              "inbox",
              "archive",
              "spam",
              "trash",
              "sent",
              "drafts"
            ]
          },
          "q": {
            "type": "string",
            "maxLength": 500
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 200
          },
          "offset": {
            "type": "integer",
            "minimum": 0
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "get_thread",
      "description": "Return the full MESSAGES in one thread WITH bodies (text + HTML), cc/bcc, threading headers, read/flag state, and attachments when the engine serves them. Pass mailbox_id to read an external (Gmail/Microsoft) thread through its provider or to force the live engine detail; omit it to read the workspace default mailbox. An empty lookup without mailbox_id returns an explicit error requesting its source mailbox. Read-only / member-level. Returns { messages, count }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "thread_id": {
            "type": "string",
            "minLength": 1
          },
          "mailbox_id": {
            "type": "string"
          }
        },
        "required": [
          "thread_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "get_attachment",
      "description": "Fetch one attachment’s BYTES (base64) by the blob_id get_thread returned. Works on external (Gmail/Microsoft) mailboxes — blob_id is the composite `<message_id>::<attachment_id>` from get_thread — AND on sovereign James mailboxes (blob-store id). mailbox_id is required (the mailbox the thread was read from). Pass thread_id too so the tool can backfill name/mime_type when the provider byte-fetch does not carry them (Gmail, James). Read-only / member-level, same fence as get_thread. Returns { name, mime_type, size, content_base64 } — or { error, size, max_bytes } (no bytes, NEVER truncated) when the attachment exceeds the 15 MB cap.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "blob_id": {
            "type": "string",
            "minLength": 1
          },
          "thread_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id",
          "blob_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "search_mail",
      "description": "Full-text SEARCH a mailbox folder by query string q (subject/body/participants), applied through each provider’s native search — sovereign James, Gmail q, and Microsoft Graph $search for CONNECTED external accounts. Pass either mailbox_id or mailbox_address for ONE mailbox (mailbox_id wins when both are passed); omit it to search across every readable mailbox (unified), external accounts included. Optional folder (default inbox), limit (≤200, default 50), offset. Read-only / member-level. Returns { threads, count, q, search_supported, has_more, next_page_token }. When search_supported is false the provider could not express the query, so an empty list means “could not filter”, NOT “no matches” — do not treat it as authoritative.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string"
          },
          "mailbox_address": {
            "type": "string",
            "minLength": 3,
            "maxLength": 320
          },
          "q": {
            "type": "string",
            "minLength": 1,
            "maxLength": 500
          },
          "folder": {
            "type": "string",
            "enum": [
              "inbox",
              "archive",
              "spam",
              "trash",
              "sent",
              "drafts"
            ]
          },
          "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 200
          },
          "offset": {
            "type": "integer",
            "minimum": 0
          }
        },
        "required": [
          "q"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "set_read",
      "description": "Set or clear the read ($seen) state on every message in a thread. Pass mailbox_id to target one mailbox; omit it to apply across the workspace's sovereign mailboxes (the bulk path). Member-level write; runs AS the calling user. Returns { thread_id, read, updated } - updated:false when the engine could not apply it (e.g. dormant, or an external provider mailbox).",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "thread_id": {
            "type": "string",
            "minLength": 1
          },
          "read": {
            "type": "boolean"
          },
          "mailbox_id": {
            "type": "string"
          }
        },
        "required": [
          "thread_id",
          "read"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "bulk_disposition",
      "description": "Move a SET of threads into a folder in one call: ARCHIVE, TRASH, SPAM, or INBOX (un-triage) - the same real move the single-thread set_disposition performs: James (JMAP) for sovereign mailboxes, provider-side for connected accounts (Graph move to deleteditems/archive/junkemail/inbox for M365, TRASH/SPAM/label edits for Gmail). Per-thread isolation: one failing thread never fails the batch. Member-level write; runs AS the calling user. Returns { succeeded, failed } (thread ids) - a thread that could not actually be moved comes back in failed, never as success. Up to 200 thread_ids per call.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "thread_ids": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1
            },
            "minItems": 1,
            "maxItems": 200
          },
          "disposition": {
            "type": "string",
            "enum": [
              "INBOX",
              "ARCHIVE",
              "TRASH",
              "SPAM"
            ]
          }
        },
        "required": [
          "thread_ids",
          "disposition"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:triage"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "list_folders",
      "description": "List every folder in a mailbox - the system role folders (Inbox/Sent/Archive/Trash/Junk/Drafts, role non-null) AND user-created custom folders (role null). Read-only / member-level. Returns { folders: [{ id, name, role, parentId, unread? }], count } - an empty list when the engine is dormant or the mailbox is external.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "create_folder",
      "description": "Create a custom folder in a mailbox, optionally nested under parent_id. Member-level write; runs AS the calling user. Returns { id, created:true } on success; engine failures are returned as errors rather than a silent created:false response.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200
          },
          "parent_id": {
            "type": "string",
            "maxLength": 500
          }
        },
        "required": [
          "mailbox_id",
          "name"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:triage"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "rename_folder",
      "description": "Rename a custom folder by id. Member-level write; runs AS the calling user. Returns { updated } - updated:false when the id is unknown, the engine is dormant, or the mailbox is external.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "folder_id": {
            "type": "string",
            "minLength": 1
          },
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200
          }
        },
        "required": [
          "mailbox_id",
          "folder_id",
          "name"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:triage"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "delete_folder",
      "description": "Delete a CUSTOM folder by id. A system/role folder (Inbox/Sent/Archive/Trash/Junk/Drafts) is NEVER deletable - the engine refuses it. Member-level write; runs AS the calling user. Returns { deleted } - deleted:false when refused, unknown, dormant, or external.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "folder_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id",
          "folder_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:triage"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "move_to_folder",
      "description": "Move a thread INTO a custom folder by folder_id (from list_folders). The custom-folder counterpart to bulk_disposition (which reaches only the system folders). Member-level write; runs AS the calling user. Returns { moved } - moved:false when the target/thread is unknown, the mailbox is external, or the engine is dormant.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "thread_id": {
            "type": "string",
            "minLength": 1
          },
          "folder_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id",
          "thread_id",
          "folder_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:triage"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "list_connected_accounts",
      "description": "List whether the caller has linked Gmail or Microsoft in Keycloak. Viewer-level; no SKU gate. Returns { accounts: [{ provider, linked }] }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:accounts"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "get_inbox_stats",
      "description": "Return Cleaner Engine inbox stats using the caller’s brokered provider token. Requires the email-ops SKU.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "provider": {
            "type": "string",
            "enum": [
              "gmail",
              "microsoft"
            ]
          }
        },
        "required": [
          "provider"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:cleaner"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "analyze_inbox",
      "description": "Run the stateless Cleaner Engine analysis using the caller’s brokered provider token. Requires the email-ops SKU.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "provider": {
            "type": "string",
            "enum": [
              "gmail",
              "microsoft"
            ]
          }
        },
        "required": [
          "provider"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:cleaner"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "plan_cleanup",
      "description": "Build a dry-run cleanup plan with protected and safe rows separated. Read-only preview; does not mutate the mailbox.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "provider": {
            "type": "string",
            "enum": [
              "gmail",
              "microsoft"
            ]
          },
          "criteria": {
            "type": "object",
            "additionalProperties": {}
          }
        },
        "required": [
          "provider"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:cleaner"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "clean_trash",
      "description": "Stage a trash cleanup batch into the agent inbox. The caller is an agent, so this does not execute immediately.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "provider": {
            "type": "string",
            "enum": [
              "gmail",
              "microsoft"
            ]
          },
          "criteria": {
            "type": "object",
            "additionalProperties": {}
          }
        },
        "required": [
          "provider"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:cleaner"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "clean_delete",
      "description": "Stage a cleanup batch into the agent inbox. For Gmail, approval archives a verified backup and moves messages to Trash, which Gmail empties after 30 days; Microsoft 365 keeps permanent deletion behind the verified-backup gate.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "provider": {
            "type": "string",
            "enum": [
              "gmail",
              "microsoft"
            ]
          },
          "criteria": {
            "type": "object",
            "additionalProperties": {}
          }
        },
        "required": [
          "provider"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:cleaner"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "organize_messages",
      "description": "Stage an organize/archive batch into the agent inbox. This is a pending approval request for an agent caller.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "provider": {
            "type": "string",
            "enum": [
              "gmail",
              "microsoft"
            ]
          },
          "criteria": {
            "type": "object",
            "additionalProperties": {}
          }
        },
        "required": [
          "provider"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:cleaner"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "unsubscribe_sender",
      "description": "Stage an unsubscribe batch into the agent inbox for a sender group. Approval later decides whether it executes.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "provider": {
            "type": "string",
            "enum": [
              "gmail",
              "microsoft"
            ]
          },
          "sender_group": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        },
        "required": [
          "provider",
          "sender_group"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:cleaner"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "undo_batch",
      "description": "Undo a cleanup batch record. This is a best-effort audit reversal and does not invent a restore path the engine does not expose.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "provider": {
            "type": "string",
            "enum": [
              "gmail",
              "microsoft"
            ]
          },
          "batch_id": {
            "type": "string"
          }
        },
        "required": [
          "provider",
          "batch_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:cleaner"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "list_agent_inbox",
      "description": "List the agent-inbox queue: agent-drafted messages awaiting human approval before send (mode=draft composes land here), plus NOTICE items from mail rules. Each item includes its kind, payload, external_source and external_ref (null without an email reference). Defaults to PENDING, at most 200 newest items. message_ids accepts up to 200 message ids and returns visible items regardless of age or state unless state is given. external_source filters by the message source; filters combine, newest first. Returns { items: [...], count }; filtered count is the number returned.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "state": {
            "type": "string",
            "enum": [
              "pending",
              "approved",
              "rejected",
              "withdrawn"
            ]
          },
          message_ids: {
            type: 'array',
            items: {
              type: 'string',
            },
            maxItems: 200,
          },
          external_source: {
            type: 'string',
          },
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:agent_inbox"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "approve_agent_inbox_item",
      "description": "Approve a PENDING agent-inbox draft: hand it to the send lane and advance the message to queued/sent. NOTICE items are acknowledged without sending or changing a message. EMAIL drafts are the human-in-the-loop SEND, so they require the email-ops entitlement. By default the approval also TRUSTS the external recipients (Wave 7 learning) so future in-thread agent replies to them can send autonomously; pass trust_recipients:false to approve without learning. body: human approvers only. Returns the updated inbox item + message.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "item_id": {
            "type": "string"
          },
          "note": {
            "type": "string",
            "maxLength": 2000
          },
          "body": {
            "type": "string",
            "maxLength": 100000,
            "description": "Optional edited plain-text body to send; human approvers only; whitespace-only differences are not counted as edits."
          },
          factual_correction: {
            type: 'boolean',
          },
          "trust_recipients": {
            "type": "boolean"
          }
        },
        "required": [
          "item_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:agent_inbox"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "bulk_approve_agent_inbox_items",
      "description": "Approve up to 200 agent-inbox drafts with paced delivery. Send-kit drafts are scheduled per sender at 61 seconds by default, direct drafts are separated by at least 2 seconds, and the result includes per-item refusals plus the first/last send and count per sender. Already-approved items are idempotent.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "item_ids": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 200
            },
            "minItems": 1,
            "maxItems": 200
          },
          "note": {
            "type": "string",
            "maxLength": 2000
          },
          factual_correction: {
            type: 'boolean',
          },
          "trust_recipients": {
            "type": "boolean"
          }
        },
        "required": [
          "item_ids"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:agent_inbox"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "reject_agent_inbox_item",
      "description": "Reject a PENDING agent-inbox draft: mark it REJECTED; the message is never sent. Returns the updated inbox item + message.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "item_id": {
            "type": "string"
          },
          "note": {
            "type": "string",
            "maxLength": 2000
          }
        },
        "required": [
          "item_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:agent_inbox"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      name: 'withdraw_agent_inbox_draft',
      description:
        'Take back a PENDING agent-inbox draft that THIS caller staged with compose_email (mode=draft), addressed by the same (external_source, external_ref) tuple. The item becomes WITHDRAWN (not REJECTED: no person decided), leaves the pending queue, can no longer be approved, and never sends. Costs mail:write (the staging scope), not agent-inbox:approve. Bound to the AUTHENTICATED CREDENTIAL that staged the draft (a PAT by its token id, a service account by its client id), never to the user: a second token of the same person, or any other application, reads ok:false not-found. A reviewer credential (a signed-in person, or a PAT holding agent-inbox:approve) is refused: it rejects instead. Drafts staged before the credential was recorded can only be rejected by a person. A draft already approved or rejected is returned unchanged with withdrawn:false. Returns { ok, withdrawn, draft }.',
      input_schema: {
        type: 'object',
        properties: {
          workspace_id: {
            type: 'string',
          },
          external_source: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
          },
          external_ref: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
          },
          note: {
            type: 'string',
            maxLength: 2000,
          },
        },
        required: ['external_source', 'external_ref'],
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      },
      scopes_required: ['write:mail'],
      tier_required: 'pro',
      read_only: false,
    },
    {
      name: 'get_agent_inbox_draft',
      description:
        'Read one agent-inbox draft by the (external_source, external_ref) tuple THIS caller staged it with, without repeating the compose call. draft.state is pending | approved | rejected | withdrawn and draft.message_status is the message status. Fenced to the same authenticated credential as withdraw: ok:false when no such draft was staged by this credential. Returns { ok, draft }.',
      input_schema: {
        type: 'object',
        properties: {
          workspace_id: {
            type: 'string',
          },
          external_source: {
            type: 'string',
            minLength: 1,
            maxLength: 64,
          },
          external_ref: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
          },
        },
        required: ['external_source', 'external_ref'],
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      },
      scopes_required: ['write:mail'],
      tier_required: 'free',
      read_only: true,
    },
    {
      "name": "propose_send_kit",
      "description": "Propose a personalised agent send kit for a human to inspect in the agent inbox. The proposal is PROPOSED and cannot authorize a send until a human approves it.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "kit_id": { "type": "string", "minLength": 1, "maxLength": 200 },
          "title": { "type": "string", "minLength": 1, "maxLength": 200 },
          "body_template": { "type": "string", "maxLength": 100000 },
          "placeholder_rules": { "type": "object", "additionalProperties": { "type": "string" } },
          "optional_lines": { "type": "array", "items": { "type": "integer", "minimum": 0 }, "maxItems": 100 },
          "subjects": { "type": "array", "items": { "type": "string", "minLength": 1, "maxLength": 500 }, "minItems": 1, "maxItems": 100 },
          "recipients": { "type": "array", "items": { "type": "string", "minLength": 1, "maxLength": 320 }, "minItems": 1, "maxItems": 1000 },
          "from_address": { "type": "string", "minLength": 1, "maxLength": 320 },
          "cap_per_day": { "type": "integer", "minimum": 0 },
          "expires_at": { "type": "string" },
          "note": { "type": "string", "maxLength": 2000 }
        },
        "required": ["kit_id", "title", "body_template", "subjects", "recipients", "from_address", "cap_per_day", "expires_at"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["write:mail"],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "list_send_kits",
      "description": "List personalised send-kit proposals and approvals, including computed EXPIRED, RETURNED, and SUPERSEDED states plus unsent_count, optionally filtered by state.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "state": { "type": "string", "enum": ["PROPOSED", "APPROVED", "REJECTED", "EXPIRED", "RETURNED", "SUPERSEDED"] }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["read:agent_inbox"],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "get_send_kit",
      "description": "Get the full send-kit definition, including retained/unsent recipients, unsent_count, and a return note when present.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "kit_id": { "type": "string", "minLength": 1, "maxLength": 200 }
        },
        "required": ["kit_id"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["read:agent_inbox"],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "approve_send_kit",
      "description": "Human-only approval of a PROPOSED personalised agent send kit by the exact template_sha256 shown to the human. The L1b full-definition form remains accepted for backward compatibility.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "kit_id": { "type": "string", "minLength": 1, "maxLength": 200 },
          "template_sha256": { "type": "string", "minLength": 64, "maxLength": 64 },
          "body_template": { "type": "string", "maxLength": 100000 },
          "placeholder_rules": { "type": "object", "additionalProperties": { "type": "string" } },
          "optional_lines": { "type": "array", "items": { "type": "integer", "minimum": 0 }, "maxItems": 100 },
          "subjects": { "type": "array", "items": { "type": "string", "minLength": 1, "maxLength": 500 }, "minItems": 1, "maxItems": 100 },
          "recipients": { "type": "array", "items": { "type": "string", "minLength": 1, "maxLength": 320 }, "minItems": 1, "maxItems": 1000 },
          "from_address": { "type": "string", "minLength": 1, "maxLength": 320 },
          "cap_per_day": { "type": "integer", "minimum": 0 },
          "expires_at": { "type": "string" }
        },
        "required": ["kit_id", "template_sha256"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["write:agent_inbox"],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "reject_send_kit",
      "description": "Human-only rejection of a PROPOSED send kit; an optional note is retained for audit.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "kit_id": { "type": "string", "minLength": 1, "maxLength": 200 },
          "note": { "type": "string", "maxLength": 2000 }
        },
        "required": ["kit_id"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["write:agent_inbox"],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "return_send_kit_to_agent",
      "description": "Human-only return of a send kit to its drafting agent; the required note becomes a NOTICE item.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "kit_id": { "type": "string", "minLength": 1, "maxLength": 200 },
          "note": { "type": "string", "minLength": 1, "maxLength": 2000 }
        },
        "required": ["kit_id", "note"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["write:agent_inbox"],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "list_trusted_correspondents",
      "description": "List the workspace’s trusted correspondents — the OUTBOUND addresses an L2 agent may auto-send to (learned when a human approves a staged draft, or added manually). Read-only / member-level. Returns { items, count }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "trust_correspondent",
      "description": "Manually add an address (jane@acme.com) OR a whole domain (acme.com) to the trusted-correspondent allowlist (source MANUAL; idempotent — re-trusting refreshes the note). scope is inferred from the value when omitted (an \"@\"-address → address; a bare domain → domain). After this, an L2 agent’s in-thread replies to the address (or any address at the trusted domain) can send autonomously. Returns the trusted-correspondent row.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "address": {
            "type": "string",
            "minLength": 3,
            "maxLength": 320
          },
          "note": {
            "type": "string",
            "maxLength": 500
          },
          "scope": {
            "type": "string",
            "enum": [
              "address",
              "domain"
            ]
          }
        },
        "required": [
          "address"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "untrust_correspondent",
      "description": "Remove an address from the trusted-correspondent allowlist — the next agent reply to it stages for human approval again. Returns { ok } (ok:false when the address was not trusted).",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "address": {
            "type": "string",
            "minLength": 3,
            "maxLength": 320
          }
        },
        "required": [
          "address"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "list_suppressed_recipients",
      "description": "List the workspace suppression records. Suppression wins over every compose, approval, scheduled-send, and send-kit path. Read-only; no unsubscribe token values are returned.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "email": {
            "type": "string",
            "format": "email"
          },
          "reason": {
            "type": "string",
            "enum": [
              "UNSUBSCRIBED",
              "BOUNCED",
              "COMPLAINT",
              "MANUAL"
            ]
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "suppress_recipient",
      "description": "Add or refresh a MANUAL workspace suppression. Requires an active MEMBER-or-higher workspace role. There is intentionally no MCP unsuppress tool; a signed-in human uses the REST DELETE route.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "email": {
            "type": "string",
            "format": "email"
          },
          "note": {
            "type": "string",
            "maxLength": 2000
          }
        },
        "required": [
          "email"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "sweep_hard_bounces",
      "description": "Scan recent sovereign mailbox messages for RFC 3464 action=failed 5.1.x hard-bounce DSNs and upsert BOUNCED suppression rows. Requires an active MEMBER-or-higher workspace role. Returns counts only; dry_run reports the counts without writing suppressions.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200
          },
          "since_days": {
            "type": "integer",
            "minimum": 1
          },
          "dry_run": {
            "type": "boolean"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "ui_navigate",
      "description": "Push a NAVIGATE command to the calling user’s open Email-Ops cockpit: route it to an app path (e.g. /mail, /agents, /agent-inbox, /cleanup, /dashboard, /insights, /mailboxes, /accounts). Applied on the user’s next focus-gated poll. No side effect. Returns { enqueued, command_id, kind }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "path": {
            "type": "string",
            "minLength": 1,
            "maxLength": 512
          }
        },
        "required": [
          "path"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "control:ui"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "ui_open_thread",
      "description": "Push an OPEN_THREAD command: navigate the user’s cockpit to /mail and select a specific thread (optionally selecting its mailbox first). Read-only UI action. Returns { enqueued, command_id, kind }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string"
          },
          "thread_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "thread_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "control:ui"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "ui_compose",
      "description": "Push a COMPOSE command that opens the cockpit composer PRE-FILLED with an optional to / subject / body (and optional thread to reply in). It does NOT send — the human reviews and sends. Use compose_email instead to actually queue/stage an outbound message. Returns { enqueued, command_id, kind }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "to": {
            "type": "string",
            "maxLength": 320
          },
          "subject": {
            "type": "string",
            "maxLength": 500
          },
          "body": {
            "type": "string",
            "maxLength": 100000
          },
          "thread_id": {
            "type": "string",
            "maxLength": 200
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "control:ui"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "ui_switch_space",
      "description": "Push a SWITCH_SPACE command: set the cockpit’s active Space (a Space id, or \"all\" for no filter), which re-scopes /mail + the agents view. Returns { enqueued, command_id, kind }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "space_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "space_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "control:ui"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "ui_notify",
      "description": "Push a NOTIFY command: show a non-blocking toast in the user’s cockpit — an agent → human status message (e.g. \"Archived 12 newsletters\"). tone ∈ info|success|warning. Returns { enqueued, command_id, kind }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "title": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200
          },
          "body": {
            "type": "string",
            "maxLength": 2000
          },
          "tone": {
            "type": "string",
            "enum": [
              "info",
              "success",
              "warning"
            ]
          }
        },
        "required": [
          "title"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "control:ui"
      ],
      "tier_required": "free",
      "read_only": false
    },
    {
      "name": "list_mail_domains",
      "description": "List the domains the sovereign mail engine (Apache James) currently serves, including verified, verifiedAt, and lastVerificationCheckAt. Read-only / member-level. Returns { domains: [{ id, domain, verified, verifiedAt, lastVerificationCheckAt }] } (id is the domain_id for get_mail_domain_verification) or { status:\"engine_not_configured\" } when no WebAdmin endpoint is wired.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:mail_engine"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "get_mail_domain_verification",
      "description": "Read one caller-workspace mail domain verification state and TXT instructions. Read-only / member-level.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "domain_id": {
            "type": "string"
          }
        },
        "required": [
          "domain_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:mail_engine"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "list_mail_accounts",
      "description": "List only engine accounts (mailbox logins) under the caller workspace’s bound domains. Each account includes id, address, display_name, provider, role (human/shared/agent), and is_default. Read-only / member-level. Returns { accounts: [...] } or { status:\"engine_not_configured\" } when no WebAdmin endpoint is wired.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:mail_engine"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "ensure_mail_domain",
      "description": "Add a domain to the mail engine if not already served (idempotent). OWNER-only. Returns { status:\"ok\"|\"failed\"|\"engine_not_configured\", result }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "domain": {
            "type": "string",
            "minLength": 1,
            "maxLength": 253
          }
        },
        "required": [
          "domain"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "admin:mail_engine"
      ],
      "tier_required": "enterprise",
      "read_only": false
    },
    {
      "name": "remove_mail_domain",
      "description": "Remove a domain from the mail engine (idempotent). OWNER-only. The domain must already be bound to the caller workspace. A domain that still has mailbox accounts is refused with 409 and blockers { mailboxes }. A successful removal also deletes the workspace claim row. Returns { status:\"ok\"|\"failed\"|\"engine_not_configured\", result }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "domain": {
            "type": "string",
            "minLength": 1,
            "maxLength": 253
          }
        },
        "required": [
          "domain"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "admin:mail_engine"
      ],
      "tier_required": "enterprise",
      "read_only": false
    },
    {
      "name": "set_mailbox_quota",
      "description": "Set (or clear) the storage quota for an engine mailbox account. OWNER-only. quota_bytes: integer bytes; null clears. Returns { status:\"ok\"|\"failed\"|\"engine_not_configured\", result }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "address": {
            "type": "string",
            "format": "email"
          },
          "quota_bytes": {
            "type": "integer",
            "minimum": 0,
            "nullable": true
          }
        },
        "required": [
          "address",
          "quota_bytes"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "admin:mail_engine"
      ],
      "tier_required": "enterprise",
      "read_only": false
    },
    {
      "name": "remove_mailbox_engine",
      "description": "Remove the mail-server account for an address (idempotent). OWNER-only. Tears down engine login and storage ONLY — does NOT delete the SoR MailboxAccount row. Returns { status:\"ok\"|\"failed\"|\"engine_not_configured\", result }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "address": {
            "type": "string",
            "format": "email"
          }
        },
        "required": [
          "address"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "admin:mail_engine"
      ],
      "tier_required": "enterprise",
      "read_only": false
    },
    {
      "name": "snooze_thread",
      "description": "Snooze a thread in a sovereign mailbox until a chosen time (ISO 8601 until): it leaves the Inbox now and the scheduler wakes it back to Inbox at that time. Member-level write; runs AS the calling user. Returns { snoozed, item } - snoozed:false when the mailbox is dormant or external, or the move was refused.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "thread_id": {
            "type": "string",
            "minLength": 1
          },
          "until": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id",
          "thread_id",
          "until"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "unsnooze_thread",
      "description": "Cancel an active snooze and restore the thread to Inbox immediately. Member-level write; runs AS the calling user. Returns { unsnoozed } - unsnoozed:false when no active snooze matches the thread or the mailbox is dormant or external.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "thread_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id",
          "thread_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "list_snoozed",
      "description": "List the active snoozed threads for one sovereign mailbox, each with its wake time. Read-only / member-level. Returns { snoozed, count } - an empty list when the mailbox is dormant or external.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "schedule_send",
      "description": "Schedule an outbound email to send later (ISO 8601 send_at) from one sovereign mailbox. The scheduler fires it at send_at through the same send lane compose_email uses, idempotent on the scheduled-send id so a retry never doubles. Member-level write; runs AS the calling user. Returns { scheduled, item } - scheduled:false when the mailbox is dormant or external.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "to_address": {
            "type": "string",
            "minLength": 1,
            "maxLength": 320
          },
          "subject": {
            "type": "string",
            "maxLength": 500
          },
          "body": {
            "type": "string",
            "maxLength": 100000
          },
          "body_html": {
            "type": "string",
            "maxLength": 100000
          },
          "to_addresses": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "maxItems": 50
          },
          "cc": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "maxItems": 50
          },
          "bcc": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "maxItems": 50
          },
          "in_reply_to_thread_id": {
            "type": "string",
            "maxLength": 500
          },
          "send_at": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id",
          "to_address",
          "send_at"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:email"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "cancel_scheduled_send",
      "description": "Cancel a pending scheduled send by id before it fires. Member-level write; runs AS the calling user. Returns { cancelled } - cancelled:false when the id is unknown, already sent or cancelled, or the owning mailbox is not actionable.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "list_scheduled_sends",
      "description": "List the pending (and in-flight) scheduled sends for one sovereign mailbox, each with its send time and payload. Read-only / member-level. Returns { scheduled_sends, count } - an empty list when the mailbox is dormant or external.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "list_agent_mailboxes",
      "description": "List the workspace's agents with their mailbox address, unread count, and pending-approval count - the lightweight roster behind the agent-world switcher. Read-only / member-level. Returns { items, count }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          }
        },
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:agents"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "get_agent_mailbox",
      "description": "Return one agent's mailbox world: its mailbox, recent inbox threads (up to thread_limit, default 25, max 100), its pending agent-inbox drafts plus state counts, and mailbox stats. Read-only / member-level. Returns the composed view, or { status: not_found } when no such agent exists in this workspace.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "agent_id": {
            "type": "string",
            "minLength": 1
          },
          "thread_limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 100
          }
        },
        "required": [
          "agent_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:agents"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "list_mail_rules",
      "description": "List one mailbox's inbound mail rules, priority ascending: each rule's name, enabled state, priority, match tree, ordered actions, and hit stats. Read-only / member-level. Returns { rules, count }.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "create_mail_rule",
      "description": "Create an inbound rule on one mailbox: a name, a match tree ({ all / any } groups of { field, op, value } conditions over from/to/subject/fromDomain), and an ordered actions list (MOVE_TO_FOLDER, ARCHIVE, TRASH, MARK_READ, NOTIFY, FORWARD_COPY, STOP). priority auto-assigns past the current max when omitted. The service validates match + actions exactly as on REST - a bad payload is refused, never stored raw. Member-level write; runs AS the calling user. Returns the created rule.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 120
          },
          "match": {
            "type": "object",
            "additionalProperties": {}
          },
          "actions": {
            "type": "array",
            "items": {}
          },
          "enabled": {
            "type": "boolean"
          },
          "priority": {
            "type": "integer"
          }
        },
        "required": [
          "mailbox_id",
          "name",
          "match",
          "actions"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "update_mail_rule",
      "description": "Update any subset of an inbound rule's fields (name, enabled, priority, match, actions); actions are MOVE_TO_FOLDER, ARCHIVE, TRASH, MARK_READ, NOTIFY, FORWARD_COPY, or STOP. Provided fields are re-validated exactly as on create. Member-level write; runs AS the calling user. Returns the updated rule, or { status: not_found } when the rule is not in this workspace + mailbox.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "rule_id": {
            "type": "string",
            "minLength": 1
          },
          "name": {
            "type": "string",
            "minLength": 1,
            "maxLength": 120
          },
          "match": {
            "type": "object",
            "additionalProperties": {}
          },
          "actions": {
            "type": "array",
            "items": {}
          },
          "enabled": {
            "type": "boolean"
          },
          "priority": {
            "type": "integer"
          }
        },
        "required": [
          "mailbox_id",
          "rule_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "delete_mail_rule",
      "description": "Delete an inbound rule from one mailbox. Member-level write; runs AS the calling user. Returns { ok:true }, or { ok:false, reason } when the rule is not in this workspace + mailbox.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "mailbox_id": {
            "type": "string",
            "minLength": 1
          },
          "rule_id": {
            "type": "string",
            "minLength": 1
          }
        },
        "required": [
          "mailbox_id",
          "rule_id"
        ],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "list_calendars",
      "description": "List the Davis calendars visible through one mailbox. Read-only; mailbox ownership and workspace scope are enforced.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "mailbox_id": { "type": "string", "minLength": 1 }
        },
        "required": ["mailbox_id"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["read:email"],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "list_events",
      "description": "List expanded VEVENTs in a UTC range, including recurrence and all-day normalization.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "mailbox_id": { "type": "string", "minLength": 1 },
          "calendar_id": { "type": "string", "minLength": 1 },
          "start": { "type": "string", "minLength": 1 },
          "end": { "type": "string", "minLength": 1 },
          "timezone": { "type": "string" }
        },
        "required": ["mailbox_id", "calendar_id", "start", "end"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["read:email"],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "find_free_time",
      "description": "Return workday slots that do not overlap Davis free/busy data.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "mailbox_id": { "type": "string", "minLength": 1 },
          "calendar_id": { "type": "string", "minLength": 1 },
          "start": { "type": "string", "minLength": 1 },
          "end": { "type": "string", "minLength": 1 },
          "duration_minutes": { "type": "integer", "minimum": 5, "maximum": 1440 },
          "timezone": { "type": "string" },
          "workday_start": { "type": "string" },
          "workday_end": { "type": "string" },
          "limit": { "type": "integer", "minimum": 1, "maximum": 20 }
        },
        "required": ["mailbox_id", "calendar_id", "start", "end", "duration_minutes"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["read:email"],
      "tier_required": "free",
      "read_only": true
    },
    {
      "name": "create_event",
      "description": "Create a Davis event; agent calls are drafts by default and require agent-inbox approval before the CalDAV write.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "mailbox_id": { "type": "string", "minLength": 1 },
          "calendar_id": { "type": "string", "minLength": 1 },
          "summary": { "type": "string", "minLength": 1, "maxLength": 500 },
          "description": { "type": ["string", "null"], "maxLength": 100000 },
          "location": { "type": ["string", "null"], "maxLength": 2000 },
          "start": { "type": "string", "minLength": 1 },
          "end": { "type": "string", "minLength": 1 },
          "all_day": { "type": "boolean" },
          "timezone": { "type": "string" },
          "recurrence_rule": { "type": ["string", "null"], "maxLength": 1000 },
          "attendees": { "type": "array", "items": { "type": "string", "minLength": 3, "maxLength": 320 }, "maxItems": 100 },
          "organizer": { "type": ["string", "null"], "maxLength": 320 },
          "status": { "type": ["string", "null"], "maxLength": 40 },
          "url": { "type": ["string", "null"], "maxLength": 2000 },
          "uid": { "type": "string" },
          "approved": { "type": "boolean" }
        },
        "required": ["mailbox_id", "calendar_id", "summary", "start", "end"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["write:mail"],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "update_event",
      "description": "Replace a Davis event; agent calls are drafts by default and require agent-inbox approval before the CalDAV write.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "mailbox_id": { "type": "string", "minLength": 1 },
          "calendar_id": { "type": "string", "minLength": 1 },
          "event_id": { "type": "string", "minLength": 1 },
          "etag": { "type": ["string", "null"] },
          "summary": { "type": "string", "minLength": 1, "maxLength": 500 },
          "description": { "type": ["string", "null"], "maxLength": 100000 },
          "location": { "type": ["string", "null"], "maxLength": 2000 },
          "start": { "type": "string", "minLength": 1 },
          "end": { "type": "string", "minLength": 1 },
          "all_day": { "type": "boolean" },
          "timezone": { "type": "string" },
          "recurrence_rule": { "type": ["string", "null"], "maxLength": 1000 },
          "attendees": { "type": "array", "items": { "type": "string", "minLength": 3, "maxLength": 320 }, "maxItems": 100 },
          "organizer": { "type": ["string", "null"], "maxLength": 320 },
          "status": { "type": ["string", "null"], "maxLength": 40 },
          "url": { "type": ["string", "null"], "maxLength": 2000 },
          "uid": { "type": "string" },
          "approved": { "type": "boolean" }
        },
        "required": ["mailbox_id", "calendar_id", "event_id", "summary", "start", "end"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["write:mail"],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "cancel_event",
      "description": "Cancel a Davis event; agent calls are drafts by default and require agent-inbox approval before the CalDAV write.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": { "type": "string" },
          "mailbox_id": { "type": "string", "minLength": 1 },
          "calendar_id": { "type": "string", "minLength": 1 },
          "event_id": { "type": "string", "minLength": 1 },
          "etag": { "type": ["string", "null"] },
          "approved": { "type": "boolean" }
        },
        "required": ["mailbox_id", "calendar_id", "event_id"],
        "additionalProperties": false,
        "$schema": "http://json-schema.org/draft-07/schema#"
      },
      "scopes_required": ["write:mail"],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "request_standing_approval",
      "description": "Stage an immutable campaign request for a human to approve. An agent principal may create it as PENDING_HUMAN; that request grants nothing until a human approves it. Renewal or widening requires a new request. Approve and revoke stay human-only.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "campaign_key": {
            "type": "string",
            "minLength": 1,
            "maxLength": 200
          },
          "mailbox_id": {
            "type": "string"
          },
          "body_template": {
            "type": "string"
          },
          "subject": {
            "type": "string"
          },
          "placeholder_rules": {
            "type": "object",
            "additionalProperties": {
              "type": "string"
            }
          },
          "optional_lines": {
            "type": "array",
            "items": {
              "type": "integer",
              "minimum": 0
            }
          },
          "cap_per_day": {
            "type": "integer",
            "minimum": 1,
            "maximum": 100000
          },
          "expires_at": {
            "type": "string",
            "format": "date-time"
          },
          "recipient_rules": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "blockedDomains": {
                "type": "array",
                "maxItems": 200,
                "items": {
                  "type": "string"
                }
              },
              "allowedDomains": {
                "type": "array",
                "maxItems": 200,
                "items": {
                  "type": "string"
                }
              }
            }
          }
        },
        "required": [
          "campaign_key",
          "mailbox_id",
          "body_template",
          "subject",
          "cap_per_day",
          "expires_at"
        ]
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "list_standing_approvals",
      "description": "Human-only campaign approval list and review links.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          }
        },
        "required": []
      },
      "scopes_required": [
        "read:email"
      ],
      "tier_required": "pro",
      "read_only": true
    },
    {
      "name": "approve_standing_approval",
      "description": "Human-only grant bound to the reviewed definition hash.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "id": {
            "type": "string"
          },
          "definition_sha256": {
            "type": "string",
            "pattern": "^[0-9a-f]{64}$"
          }
        },
        "required": [
          "id",
          "definition_sha256"
        ]
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    },
    {
      "name": "revoke_standing_approval",
      "description": "Human-only immediate revocation of subsequent campaign send reservations.",
      "input_schema": {
        "type": "object",
        "properties": {
          "workspace_id": {
            "type": "string"
          },
          "id": {
            "type": "string"
          }
        },
        "required": [
          "id"
        ]
      },
      "scopes_required": [
        "write:mail"
      ],
      "tier_required": "pro",
      "read_only": false
    }
  ],
  "resources": [],
  "prompts": []
};
