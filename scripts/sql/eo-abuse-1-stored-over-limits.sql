-- EO-ABUSE-1 release kit. READ-ONLY; not run by the author.
-- Lists stored send kits and standing approvals whose placeholder_rules exceed the limits that
-- now bind NEW input (32 rules, 64-char source, 2048 bytes total). Stored rows are never refused
-- by these limits; this is for awareness.
--
-- RUN AS: a superuser or a BYPASSRLS role with SELECT on both tables. email_ops_ro and
-- email_ops_app are subject to FORCE ROW LEVEL SECURITY and would see ZERO rows, so the first
-- statement below raises unless the current role bypasses RLS.
-- Lengths are UTF-16 code units (like the app's String.length), not code points.
-- Column names follow the Prisma models (quoted camelCase).

DO $$
BEGIN
  IF NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'eo-abuse-1: role % does not bypass RLS; this report would silently return 0 rows. Re-run as a superuser or BYPASSRLS role.', current_user;
  END IF;
END $$;

WITH rules AS (
  SELECT 'send_kit'::text AS kind, "workspaceId" AS ws, "kitId" AS id, "placeholderRules" AS r
    FROM "agent_send_kits"
   WHERE CASE WHEN jsonb_typeof("placeholderRules") = 'object' THEN true ELSE false END
  UNION ALL
  SELECT 'standing_approval', "workspaceId", id::text, "placeholderRules"
    FROM "standing_approvals"
   WHERE CASE WHEN jsonb_typeof("placeholderRules") = 'object' THEN true ELSE false END
), stats AS (
  SELECT kind, ws, id,
         (SELECT count(*) FROM jsonb_object_keys(r)) AS rule_count,
         -- UTF-16 units: code points above U+FFFF count twice.
         (SELECT coalesce(max(length(v) + length(regexp_replace(v, '[^\U00010000-\U0010FFFF]', '', 'g'))), 0)
            FROM jsonb_each_text(r) AS e(k, v)) AS max_source_utf16,
         (SELECT coalesce(sum(octet_length(k) + octet_length(v)), 0)
            FROM jsonb_each_text(r) AS e(k, v)) AS total_bytes
    FROM rules
)
SELECT *
  FROM stats
 WHERE CASE WHEN rule_count > 32 THEN true
            WHEN max_source_utf16 > 64 THEN true
            WHEN total_bytes > 2048 THEN true
            ELSE false END;
