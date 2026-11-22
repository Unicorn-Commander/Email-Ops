#!/usr/bin/env node

/*
 * AUD-EO-1 one-time cleanup: revoke customer memberships that were seeded
 * into the bootstrap workspace before the seed was limited to
 * EMAIL_OPS_BOOTSTRAP_DOMAINS.
 *
 * Run from backend/ with the backend dependencies available:
 *   node -r ts-node/register ../scripts/prune-bootstrap-memberships.ts           # dry run
 *   node -r ts-node/register ../scripts/prune-bootstrap-memberships.ts --apply   # revoke
 *   node -r ts-node/register ../scripts/prune-bootstrap-memberships.ts --revert <file>  # undo
 *
 * --apply first writes a revert record (every affected row's prior status and
 * isDefault) to ./bootstrap-prune-revert-<timestamp>.json, fsynced, and prints
 * its path; no row changes if that write fails. --revert <file> restores
 * exactly those rows (only rows still REVOKED).
 *
 * Reads DEFAULT_WORKSPACE_ID and EMAIL_OPS_BOOTSTRAP_DOMAINS from the process
 * environment; refuses to run when the domain list is empty. Revocation is a
 * status change (REVOKED), never a delete. Prints membership keys and emails
 * only; no credential is read or printed.
 */

const fs = require("fs");
const path = require("path");
const { PrismaClient } = require("../backend/node_modules/@prisma/client");
const {
  pruneForeignBootstrapMemberships,
  revertBootstrapPrune,
} = require("../backend/src/common/workspace/bootstrap-membership-prune");
const {
  DEFAULT_WORKSPACE_FALLBACK,
} = require("../backend/src/common/workspace/workspace.util");

async function main(): Promise<void> {
  const usage =
    "Usage: prune-bootstrap-memberships.ts [--apply | --revert <file>]";
  const args = process.argv.slice(2);
  const prisma = new PrismaClient();
  try {
    if (args[0] === "--revert") {
      if (args.length !== 2) throw new Error(usage);
      const record = JSON.parse(fs.readFileSync(args[1], "utf8"));
      const out = await revertBootstrapPrune(prisma, record);
      for (const k of out.restored) console.log(`restored ${k}`);
      for (const k of out.skipped)
        console.log(`skipped ${k}: no longer REVOKED`);
      return;
    }
    if (args.some((a) => a !== "--apply")) throw new Error(usage);
    const apply = args.includes("--apply");
    const recordPath = path.resolve(
      `bootstrap-prune-revert-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
    );
    const result = await pruneForeignBootstrapMemberships(prisma, {
      bootstrapWorkspaceId:
        process.env.DEFAULT_WORKSPACE_ID || DEFAULT_WORKSPACE_FALLBACK,
      bootstrapDomains: process.env.EMAIL_OPS_BOOTSTRAP_DOMAINS,
      apply,
      writeRevertRecord: (record: unknown) => {
        // "wx": never overwrite an earlier record; fsync before any update.
        const fd = fs.openSync(recordPath, "wx", 0o600);
        try {
          fs.writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        console.log(`Revert record written: ${recordPath}`);
      },
    });
    for (const r of result.revoke) {
      console.log(
        `${result.applied ? "REVOKED" : "WOULD REVOKE"} ${r.userKey} ${r.email} (${r.role}; was ${r.priorStatus}, isDefault=${r.priorIsDefault})`,
      );
    }
    for (const k of result.kept) console.log(`kept ${k.userKey}: ${k.reason}`);
    if (!result.applied && result.revoke.length)
      console.log("Dry run. Re-run with --apply to revoke.");
    if (result.applied)
      console.log(
        `Undo: ... prune-bootstrap-memberships.ts --revert ${recordPath}`,
      );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Prune failed.");
  process.exitCode = 1;
});
