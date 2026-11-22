#!/usr/bin/env node

/*
 * AUD-EO-1 one-time cleanup: revoke customer memberships that were seeded
 * into the bootstrap workspace before the seed was limited to
 * EMAIL_OPS_BOOTSTRAP_DOMAINS.
 *
 * Run from backend/ with the backend dependencies available:
 *   node -r ts-node/register ../scripts/prune-bootstrap-memberships.ts           # dry run
 *   node -r ts-node/register ../scripts/prune-bootstrap-memberships.ts --apply   # revoke
 *
 * Reads DEFAULT_WORKSPACE_ID and EMAIL_OPS_BOOTSTRAP_DOMAINS from the process
 * environment; refuses to run when the domain list is empty. Revocation is a
 * status change (REVOKED), never a delete. Prints membership keys and emails
 * only; no credential is read or printed.
 */

const { PrismaClient } = require("../backend/node_modules/@prisma/client");
const {
  pruneForeignBootstrapMemberships,
} = require("../backend/src/common/workspace/bootstrap-membership-prune");
const {
  DEFAULT_WORKSPACE_FALLBACK,
} = require("../backend/src/common/workspace/workspace.util");

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--apply");
  if (unknown.length)
    throw new Error("Usage: prune-bootstrap-memberships.ts [--apply]");
  const prisma = new PrismaClient();
  try {
    const result = await pruneForeignBootstrapMemberships(prisma, {
      bootstrapWorkspaceId:
        process.env.DEFAULT_WORKSPACE_ID || DEFAULT_WORKSPACE_FALLBACK,
      bootstrapDomains: process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS,
      apply: args.includes("--apply"),
    });
    for (const r of result.revoke) {
      console.log(
        `${result.applied ? "REVOKED" : "WOULD REVOKE"} ${r.userKey} ${r.email} (${r.role})`,
      );
    }
    for (const k of result.kept) console.log(`kept ${k.userKey}: ${k.reason}`);
    if (!result.applied && result.revoke.length)
      console.log("Dry run. Re-run with --apply to revoke.");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Prune failed.");
  process.exitCode = 1;
});
