/**
 * EO-MEMBER-ADD-1 guard: the revokedSource migration stays additive, has no
 * backfill and no default, and says in its head comment why NULL stays closed
 * and what the way back is. Hermetic: reads the SQL file only.
 */
import * as fs from 'fs';
import * as path from 'path';

const file = path.join(
  __dirname,
  '..',
  'prisma',
  'migrations',
  '20261222000000_membership_revoked_source',
  'migration.sql',
);
const sql = fs.readFileSync(file, 'utf8');
const head = sql
  .split('\n')
  .filter((l) => l.startsWith('--'))
  .join('\n');
const code = sql.replace(/--[^\n]*/g, '');

describe('membership revokedSource migration', () => {
  it('adds one nullable enum column with exactly two values, no default', () => {
    expect(code).toContain(
      `CREATE TYPE "MembershipRevokedSource" AS ENUM ('CONTROL_PLANE', 'WORKSPACE')`,
    );
    expect(code).toContain(
      `ALTER TABLE "memberships" ADD COLUMN "revokedSource" "MembershipRevokedSource";`,
    );
    expect(code).not.toMatch(/"revokedSource"[^;]*(DEFAULT|NOT NULL)/i);
  });
  it('does not backfill, rewrite or drop anything', () => {
    expect(code).not.toMatch(/\bUPDATE\b\s+"?memberships/i);
    expect(code).not.toMatch(/\b(DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM)\b/i);
  });
  it('explains in its head why NULL stays closed and the way back', () => {
    expect(head).toMatch(/NULL stays CLOSED/);
    expect(head).toMatch(/previous image on this schema works/);
    expect(head).toMatch(/dropping the column by hand is safe/);
  });
});
