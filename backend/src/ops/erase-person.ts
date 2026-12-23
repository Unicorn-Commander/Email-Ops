import { Prisma, PrismaClient } from '@prisma/client';
import { erasePerson, ErasureOptions, ErasureRefusal } from './person-erasure';

export const SERIALIZATION_RETRY_MESSAGE =
  'Another change was written at the same moment. Nothing was changed. Run the same command again.';

const GENERIC_FAILURE_MESSAGE =
  'Erasure failed; transaction rolled back. Check database availability and retry the dry run.';

export function isSerializationConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2034') return true;
    // Measured on PostgreSQL 16 with Prisma 5.22: an interactive Serializable transaction
    // broken by a concurrent writer leaves the failing statement as P2010 with
    // meta.code 40001, not P2034. The text match is the fallback, never the primary.
    if (error.code === 'P2010' && String((error.meta as { code?: unknown })?.code ?? '') === '40001')
      return true;
  }
  const message = error instanceof Error ? error.message : '';
  return /could not serialize access|SQLSTATE 40001/i.test(message);
}

// One plain sentence per failure class. Never echo Prisma text: it can carry SQL
// values and connection strings. A serialization conflict rolls back ALL work, so
// the operator only has to ask again; product code never re-runs an erasure itself.
export function refusalMessage(error: unknown): string {
  if (error instanceof ErasureRefusal) return error.message;
  return isSerializationConflict(error) ? SERIALIZATION_RETRY_MESSAGE : GENERIC_FAILURE_MESSAGE;
}

export function parseArguments(argv: string[]): ErasureOptions {
  if (argv[0] !== 'erase-person')
    throw new ErasureRefusal(
      'Expected erase-person --user <id> --workspace <id> [--all-workspaces] [--apply] --hold-check <ref|none-found>.',
    );
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (flags.has(arg) || arg in values) throw new ErasureRefusal('Duplicate option.');
    if (['--apply', '--all-workspaces'].includes(arg)) flags.add(arg);
    else if (['--user', '--workspace', '--hold-check'].includes(arg)) {
      const value = argv[++i];
      if (!value?.trim() || value.startsWith('--'))
        throw new ErasureRefusal('Missing option value.');
      values[arg] = value;
    } else throw new ErasureRefusal('Unknown option.');
  }
  return {
    user: values['--user'],
    workspace: values['--workspace'],
    holdCheck: values['--hold-check'],
    apply: flags.has('--apply'),
    allWorkspaces: flags.has('--all-workspaces'),
  };
}

async function main() {
  let db: PrismaClient | undefined;
  try {
    const options = parseArguments(process.argv.slice(2));
    const url = process.env.ADMIN_DATABASE_URL;
    if (!url)
      throw new ErasureRefusal(
        'ADMIN_DATABASE_URL must be supplied through the operator environment.',
      );
    db = new PrismaClient({ datasources: { db: { url } }, log: [] });
    const result = await erasePerson(db, options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    // Prisma errors can contain SQL values and connection strings. Never echo them.
    process.stderr.write(`${refusalMessage(error)}\n`);
    process.exitCode = 1;
  } finally {
    await db?.$disconnect();
  }
}
if (require.main === module) void main();
