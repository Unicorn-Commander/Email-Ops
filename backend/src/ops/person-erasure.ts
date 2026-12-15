import { createHash } from 'crypto';
import { pendingRules } from './person-erasure.pending';
import { PERSON_ERASURE_LEDGER_PREFIX } from './person-erasure.ledger';
import { Prisma, PrismaClient } from '@prisma/client';
import { SCHEDULER_ADVISORY_LOCK_KEY } from '../scheduling/scheduling.worker';
import {
  CONSENT_KEPT,
  erasureRules,
  identifier,
  ErasureRefusal,
  ErasureRule,
  matches,
} from './person-erasure.rules';
import {
  privateMailboxes,
  privateMailboxRules,
  privateMailboxSteps,
} from './person-erasure.mailboxes';

export interface ErasureOptions {
  user: string;
  workspace: string;
  allWorkspaces?: boolean;
  apply?: boolean;
  holdCheck?: string;
}
export { ErasureRefusal };
export const personHash = (id: string) => createHash('sha256').update(id).digest('hex');

export async function countRule(
  tx: Prisma.TransactionClient,
  rule: ErasureRule,
  readBack = false,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ count: bigint }[]>(
    Prisma.sql`SELECT count(*) FROM ${identifier(rule.table)} WHERE ${readBack ? (rule.remaining ?? rule.where) : rule.where}`,
  );
  return Number(row.count);
}

export async function erasePerson(db: PrismaClient, options: ErasureOptions) {
  if (!options.user || !options.workspace)
    throw new ErasureRefusal('User id and workspace are required.');
  if (options.apply && !options.holdCheck?.trim())
    throw new ErasureRefusal('Apply requires --hold-check <reference|none-found>.');
  if (options.holdCheck && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(options.holdCheck))
    throw new ErasureRefusal('Hold check must be an opaque reference, without personal data.');
  return db.$transaction(
    async (tx) => {
      if (!options.apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      const [role] = await tx.$queryRaw<
        { admin: boolean }[]
      >`SELECT rolsuper OR rolbypassrls AS admin FROM pg_roles WHERE rolname = current_user`;
      if (!role?.admin)
        throw new ErasureRefusal('An operator database role with BYPASSRLS is required.');
      if (options.apply) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SCHEDULER_ADVISORY_LOCK_KEY}::bigint)`;
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${options.user} FOR UPDATE`;
      }
      const hash = personHash(options.user);
      const ledgerId = `${PERSON_ERASURE_LEDGER_PREFIX}${hash}`;
      const existing = await tx.agentActionEvent.findUnique({ where: { id: ledgerId } });
      if (existing) {
        if (existing.workspaceId !== options.workspace)
          throw new ErasureRefusal('Repeat erasure must use its original workspace.');
        return {
          mode: 'no-op',
          subjectSha256: hash,
          counts: {},
          columns: [],
          externalSteps: [
            {
              system: 'Operator',
              action: 'Complete any outstanding steps from the saved dry-run/apply output',
              reference: 'operator request',
              workspaceId: options.workspace,
            },
          ],
        };
      }
      const user = await tx.user.findUnique({ where: { id: options.user } });
      if (!user) throw new ErasureRefusal('User not found.');
      const keys = [
        ...new Set([user.id, user.keycloakId, user.email].filter((key): key is string => !!key)),
      ];
      const memberships = await tx.membership.findMany({ where: { userKey: { in: keys } } });
      if (!memberships.some((row) => row.workspaceId === options.workspace))
        throw new ErasureRefusal('Workspace is unrelated to this person.');
      if (
        !options.allWorkspaces &&
        memberships.some((row) => row.workspaceId !== options.workspace && row.status === 'ACTIVE')
      )
        throw new ErasureRefusal('Other active memberships require --all-workspaces.');
      if (
        options.holdCheck &&
        keys.some((key) => options.holdCheck!.toLowerCase().includes(key.toLowerCase()))
      )
        throw new ErasureRefusal('Hold check must not contain a person identifier.');
      if (options.apply) {
        await tx.$queryRaw(
          Prisma.sql`SELECT "userKey" FROM memberships WHERE "userKey" IN (${Prisma.join(keys)}) ORDER BY "workspaceId", "userKey" FOR UPDATE`,
        );
      }
      const personal = await privateMailboxes(tx, { id: user.id, keys, hash, credentials: [] });
      const mailboxes = await tx.mailboxAccount.findMany({
        where: {
          ownerKey: { in: keys },
          id: { notIn: personal.map((row) => row.id) },
        },
        select: { id: true, workspaceId: true },
      });
      const devices = await tx.calendarDeviceKey.findMany({
        where: { createdById: { in: keys } },
        select: { davisAppId: true, workspaceId: true },
      });
      const externalSteps = [
        ...devices.map((device) => ({
          system: 'Davis',
          action: 'Revoke device key after commit; confirm absent',
          workspaceId: device.workspaceId,
          reference: device.davisAppId,
        })),
        ...privateMailboxSteps(personal),
        ...mailboxes.map((mailbox) => ({
          system: 'Apache James / workspace mail engine',
          action: 'Rotate mailbox password and invalidate sessions after commit',
          workspaceId: mailbox.workspaceId,
          reference: mailbox.id,
        })),
        {
          system: 'Identity provider',
          action:
            'Revoke person sessions and refresh tokens after commit using the operator request',
          workspaceId: options.workspace,
          reference: 'operator request',
        },
      ];
      const tokens = await tx.personalAccessToken.findMany({
        where: { userId: user.id },
        select: { id: true },
      });
      const person = {
        id: user.id,
        keys,
        hash,
        credentials: tokens.map((token) => `pat:${token.id}`),
      };
      const rules = [
        ...(await pendingRules(tx, person)),
        ...privateMailboxRules(personal),
        ...erasureRules(person),
      ];
      const columns: { table: string; column: string; action: string; count: number }[] = [];
      const counts: Record<string, number> = {};
      for (const table of new Set(rules.map((rule) => rule.table))) {
        counts[table] = await countRule(tx, {
          table,
          column: '*',
          action: '',
          where: Prisma.sql`(${Prisma.join(
            rules.filter((rule) => rule.table === table).map((rule) => rule.where),
            ') OR (',
          )})`,
        });
      }
      for (const rule of rules)
        columns.push({
          table: rule.table,
          column: rule.column,
          action: rule.action,
          count: await countRule(tx, rule),
        });
      const consentKept: { tables: string[]; action: string; reason: string; count: number }[] = [];
      for (const kept of CONSENT_KEPT)
        consentKept.push({
          tables: [kept.table],
          action: 'KEPT',
          reason: kept.reason,
          count: await countRule(tx, {
            table: kept.table,
            column: 'email',
            action: 'KEPT',
            where: matches('email', keys),
          }),
        });
      const captured = new Map<ErasureRule, string[]>();
      if (options.apply) {
        for (const rule of rules) {
          if (rule.final && rule.key) {
            const rows = await tx.$queryRaw<{ key: string }[]>(
              Prisma.sql`SELECT ${identifier(rule.key)}::text AS key FROM ${identifier(rule.table)} WHERE ${rule.where}`,
            );
            captured.set(
              rule,
              rows.map((row) => row.key),
            );
          }
          if (rule.set)
            await tx.$executeRaw(
              Prisma.sql`UPDATE ${identifier(rule.table)} SET ${rule.set} WHERE ${rule.where}`,
            );
          else
            await tx.$executeRaw(
              Prisma.sql`DELETE FROM ${identifier(rule.table)} WHERE ${rule.where}`,
            );
        }
      }
      if (options.apply) {
        // No catch here: a failed assertion or SQL statement rolls back ALL work.
        for (const rule of rules) {
          const capturedKeys = captured.get(rule) ?? [];
          if (
            (await countRule(tx, rule, true)) ||
            (capturedKeys.length &&
              (await countRule(
                tx,
                {
                  ...rule,
                  remaining: Prisma.sql`${identifier(rule.key!)}::text IN (${Prisma.join(capturedKeys)}) AND NOT COALESCE((${rule.final!}), false)`,
                },
                true,
              )))
          )
            throw new ErasureRefusal(
              `Read-back failed for ${rule.table}.${rule.column}; transaction rolled back.`,
            );
        }
        await tx.agentActionEvent.create({
          data: {
            id: ledgerId,
            workspaceId: options.workspace,
            kind: 'MAILBOX_ACCESS_REVOKED',
            actorUcUid: null,
            detail: JSON.stringify({
              kind: 'person-erasure-v1',
              subjectSha256: hash,
              counts,
              holdCheck: options.holdCheck,
            }),
          },
        });
      }
      return {
        mode: options.apply ? 'applied' : 'dry-run',
        externalSteps,
        scope: 'Global person erasure; retained inactive memberships included',
        subjectSha256: hash,
        counts,
        columns,
        kept: [
          {
            tables: ['mailbox_accounts', 'email_messages', 'sms_messages'],
            action: 'KEPT',
            reason:
              'workspace mailbox content (workspace-engine mailboxes only; private connected accounts are deleted)',
          },
          ...consentKept,
          {
            // S5: the database apply is not a mail-store erasure.
            tables: ['Apache James mail store (outside the database)'],
            action: 'NOT READ, NOT REMOVED',
            reason:
              'message bodies and headers in the James store are never read or removed by this command; a James-store content erasure is a separate operator decision (docs/ops/person-erasure.md, "James store content")',
            mailboxes: mailboxes.map((mailbox) => mailbox.id),
          },
        ],
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 60_000,
    },
  );
}
