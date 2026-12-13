import { createHash } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { erasureRules, identifier, ErasureRule } from './person-erasure.rules';

export interface ErasureOptions {
  user: string;
  workspace: string;
  allWorkspaces?: boolean;
  apply?: boolean;
  holdCheck?: string;
}
export class ErasureRefusal extends Error {}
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
  if (options.apply) throw new ErasureRefusal('Apply is not available in this revision.');
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      const [role] = await tx.$queryRaw<
        { admin: boolean }[]
      >`SELECT rolsuper OR rolbypassrls AS admin FROM pg_roles WHERE rolname = current_user`;
      if (!role?.admin)
        throw new ErasureRefusal('An operator database role with BYPASSRLS is required.');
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
      const tokens = await tx.personalAccessToken.findMany({
        where: { userId: user.id },
        select: { id: true },
      });
      const hash = personHash(user.id);
      const rules = erasureRules({
        id: user.id,
        keys,
        hash,
        credentials: tokens.map((token) => `pat:${token.id}`),
      });
      const columns = [];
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
      return {
        mode: 'dry-run',
        subjectSha256: hash,
        counts,
        columns,
        kept: [
          {
            tables: [
              'mailbox_accounts',
              'external_imap_accounts',
              'email_messages',
              'sms_messages',
            ],
            action: 'KEPT',
            reason: 'workspace mailbox content',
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
