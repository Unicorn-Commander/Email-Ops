"""Verify erasure fences with real Postgres. Run serially, never beside Jest.

Requires TEST_DATABASE_URL pointing to a disposable migrated database.
Only erasure source files are temporarily changed; every file is restored in finally.
Jest must report a failed test, not only a compilation or missing-test error.
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile

BACKEND = Path(__file__).resolve().parents[1]
SOURCE = BACKEND / "src/ops/person-erasure.ts"
RULES = BACKEND / "src/ops/person-erasure.rules.ts"
PENDING = BACKEND / "src/ops/person-erasure.pending.ts"
MAILBOXES = BACKEND / "src/ops/person-erasure.mailboxes.ts"


APPLY_ANCHOR = "// No catch here: a failed assertion or SQL statement rolls back ALL work."


def refusal(message):
    original = f"throw new ErasureRefusal('{message}');"
    return original, original.replace("throw ", "void ", 1)


MUTATIONS = [
    ("read-only", SOURCE,
     "if (!options.apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;", "",
     "READ ONLY rejects"),
    ("hold-check", SOURCE, *refusal("Apply requires --hold-check <reference|none-found>."),
     "refuses missing hold"),
    ("workspace", SOURCE, *refusal("Workspace is unrelated to this person."),
     "refuses unrelated workspace"),
    ("all-workspaces", SOURCE, *refusal("Other active memberships require --all-workspaces."),
     "refuses other ACTIVE memberships"),
    ("admin-role", SOURCE,
     *refusal("An operator database role with BYPASSRLS is required."),
     "refuses an ordinary application DB role"),
    ("read-back", SOURCE, "(await countRule(tx, rule, true)) ||", "false ||",
     "read-back detects"),
    ("idempotence", SOURCE, "if (existing) {", "if (existing && options.user === '') {",
     "repeat apply is a no-op"),
    ("pending-send", PENDING, "state = 'CANCELLED', payload", "state = state, payload",
     "cancels PENDING and CLAIMED"),
    ("attribution-rule", RULES, "clear('email_messages', ['actorUcUid']);", "",
     "apply changes exactly"),
    ("ledger-privacy", SOURCE, "kind: 'person-erasure-v1',", "kind: 'person-erasure-v1', rawId: options.user,",
     "repeat apply is a no-op"),
    ("serializable", SOURCE, "Prisma.TransactionIsolationLevel.Serializable",
     "Prisma.TransactionIsolationLevel.ReadCommitted", "uses Serializable isolation"),
    ("lock-timeout", SOURCE, "SET LOCAL lock_timeout = '5s'", "SET LOCAL lock_timeout = '0'",
     "uses Serializable isolation"),
    ("S1-private-mailboxes", SOURCE, "...privateMailboxRules(personal),", "",
     "S1 deletes private connected accounts"),
    ("S1-classification", MAILBOXES,
     ".filter((row) => PRIVATE_PROVIDERS.includes(row.provider) || row.externalImap)",
     ".filter(() => false)", "S1 deletes private connected accounts"),
    ("S1-unclassified", MAILBOXES, "if (unknown.length)", "if (false)",
     "refuses a person-owned mailbox with an unclassified provider"),
    ("S2-approved-kits", PENDING, "{ proposedBy: { in: keys } }, { approvedBy: { in: keys } }",
     "{ proposedBy: { in: keys } }",
     "S2 supersedes a kit"),
    ("S3-contact-cache", RULES, "remove('mail_contacts', 'email');", "", "S3 scrubs the contact cache"),
    ("S3-kept-report", SOURCE, "...consentKept,", "", "S3 scrubs the contact cache"),
    ("S4-final-state", SOURCE, "(capturedKeys.length &&", "(false &&", "S4 read-back"),
    ("S5-boundary-output", SOURCE, "action: 'NOT READ, NOT REMOVED',", "action: 'KEPT',",
     "S5 states the James-store boundary"),
    ("S5-no-store-client", SOURCE, "import { createHash } from 'crypto';",
     "import { createHash } from 'crypto';\nimport '../mail-engine-admin/james-admin.client';",
     "S5 states the James-store boundary"),
    ("O1-activity-filter", BACKEND / "src/agent-controls/agent-controls.service.ts",
     "where: { workspaceId, NOT: { id: { startsWith: PERSON_ERASURE_LEDGER_PREFIX } } },",
     "where: { workspaceId },", "O1 every agent_action_events reader"),
    # R-1: an apply that writes a co-member's rows in another workspace they belong to.
    ("R-1-other-workspace", SOURCE, APPLY_ANCHOR,
     "await tx.$executeRaw`UPDATE mail_contacts SET \"displayName\" = 'Unplanned' "
     "WHERE \"workspaceId\" <> ${options.workspace} AND \"workspaceId\" IN (SELECT "
     "\"workspaceId\" FROM memberships WHERE \"userKey\" IN (SELECT \"userKey\" FROM "
     "memberships WHERE \"workspaceId\" = ${options.workspace}))`;\n" + APPLY_ANCHOR,
     "refuses other ACTIVE memberships"),
    # R-2: an apply that writes a table absent from plan.counts.
    ("R-2-unplanned-table", SOURCE, APPLY_ANCHOR,
     "await tx.$executeRaw`UPDATE agents SET \"displayName\" = 'Unplanned' "
     "WHERE \"workspaceId\" = ${options.workspace}`;\n" + APPLY_ANCHOR,
     "apply changes exactly"),
]


def main():
    if not os.environ.get("TEST_DATABASE_URL"):
        raise SystemExit("TEST_DATABASE_URL is required; no database fallback is allowed")
    logs = Path(tempfile.mkdtemp(prefix="eo-erase-mutations-"))
    for name, path, old, new, test_name in MUTATIONS:
        original = path.read_text()
        if original.count(old) != 1:
            raise SystemExit(f"Mutation anchor changed: {name}")
        try:
            path.write_text(original.replace(old, new, 1))
            result = subprocess.run(
                ["node", "node_modules/jest/bin/jest.js", "--selectProjects", "integration",
                 "--runInBand", "--runTestsByPath", "src/ops/person-erasure.integration.spec.ts",
                 "--testNamePattern", test_name],
                cwd=BACKEND, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                timeout=120,
            )
            (logs / f"{name}.log").write_text(result.stdout)
            if result.returncode == 0 or not re.search(r"Tests:\s+[1-9]\d* failed", result.stdout):
                raise SystemExit(f"Mutation was not caught by its test: {name}; inspect {logs}")
            print(f"PASS: test rejected removed {name} fence", flush=True)
        finally:
            path.write_text(original)
    print(f"All {len(MUTATIONS)} mutations rejected; sources restored. Logs: {logs}")


if __name__ == "__main__":
    main()
