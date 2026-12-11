/**
 * EO-DOWNSQL-1 guard: the two December scheduled_sends migrations must ship a
 * down.sql that drops exactly the columns their migration.sql added, and
 * nothing else.
 *
 * Hermetic: reads migration SQL files from disk only, no database.
 */
import * as fs from 'fs';
import * as path from 'path';

const MIGRATIONS_DIR = path.join(__dirname, '..', 'prisma', 'migrations');

const REQUIRED_DROPS: Record<string, string[]> = {
  '20261207000000_scheduled_send_failure_reason': ['failureReason'],
  '20261207140000_scheduled_send_retry': ['attemptCount'],
};

/** Every "ALTER TABLE ... DROP COLUMN ..." statement in a SQL file. */
function dropColumnStatements(sql: string): string[] {
  return sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map((stmt) => stmt.replace(/\s+/g, ' ').trim())
    .filter((stmt) => /ALTER TABLE .* DROP COLUMN/i.test(stmt));
}

describe('scheduled_sends migrations ship a down.sql (EO-DOWNSQL-1)', () => {
  for (const [migration, columns] of Object.entries(REQUIRED_DROPS)) {
    describe(migration, () => {
      const downPath = path.join(MIGRATIONS_DIR, migration, 'down.sql');

      it('has a down.sql next to its migration.sql', () => {
        expect(fs.existsSync(path.join(MIGRATIONS_DIR, migration, 'migration.sql'))).toBe(true);
        expect(fs.existsSync(downPath)).toBe(true);
      });

      it('drops exactly the columns it added and nothing else', () => {
        const expected = columns.map(
          (col) => `ALTER TABLE "scheduled_sends" DROP COLUMN IF EXISTS "${col}"`,
        );
        const actual = dropColumnStatements(fs.readFileSync(downPath, 'utf8'));
        expect(actual.sort()).toEqual(expected.sort());
      });
    });
  }
});
