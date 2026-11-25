-- EO-ABUSE-1 release kit. READ-ONLY: lists stored send kits and standing approvals whose
-- placeholder_rules exceed the limits that now bind NEW input (32 rules, 64-char source,
-- 2048 bytes total). Stored rows are not refused by these limits; this is for awareness.
-- Not run by the author. Column names follow the Prisma models (quoted camelCase).
SELECT 'send_kit' AS kind, "workspaceId", "kitId" AS id,
       (SELECT count(*) FROM jsonb_object_keys("placeholderRules")) AS rule_count,
       (SELECT coalesce(max(length(v)), 0) FROM jsonb_each_text("placeholderRules") AS e(k, v)) AS max_source_chars,
       (SELECT coalesce(sum(octet_length(k) + octet_length(v)), 0)
          FROM jsonb_each_text("placeholderRules") AS e(k, v)) AS total_bytes
  FROM "agent_send_kits"
 WHERE jsonb_typeof("placeholderRules") = 'object'
   AND ((SELECT count(*) FROM jsonb_object_keys("placeholderRules")) > 32
     OR (SELECT coalesce(max(length(v)), 0) FROM jsonb_each_text("placeholderRules") AS e(k, v)) > 64
     OR (SELECT coalesce(sum(octet_length(k) + octet_length(v)), 0)
           FROM jsonb_each_text("placeholderRules") AS e(k, v)) > 2048)
UNION ALL
SELECT 'standing_approval', "workspaceId", id::text,
       (SELECT count(*) FROM jsonb_object_keys("placeholderRules")),
       (SELECT coalesce(max(length(v)), 0) FROM jsonb_each_text("placeholderRules") AS e(k, v)),
       (SELECT coalesce(sum(octet_length(k) + octet_length(v)), 0)
          FROM jsonb_each_text("placeholderRules") AS e(k, v))
  FROM "standing_approvals"
 WHERE jsonb_typeof("placeholderRules") = 'object'
   AND ((SELECT count(*) FROM jsonb_object_keys("placeholderRules")) > 32
     OR (SELECT coalesce(max(length(v)), 0) FROM jsonb_each_text("placeholderRules") AS e(k, v)) > 64
     OR (SELECT coalesce(sum(octet_length(k) + octet_length(v)), 0)
           FROM jsonb_each_text("placeholderRules") AS e(k, v)) > 2048);
