import { Prisma } from '@prisma/client';
import {
  isSerializationConflict,
  parseArguments,
  refusalMessage,
  SERIALIZATION_RETRY_MESSAGE,
} from './erase-person';
import { ErasureRefusal } from './person-erasure';

// EO-ERASE-40001-FLAKE-1: the operator line for SQLSTATE 40001. Planted, so no
// database is needed; the planted error is what Prisma raises for a Serializable
// conflict broken by a concurrent writer.
describe('erase-person serialization conflict sentence (planted 40001)', () => {
  const planted = [
    new Prisma.PrismaClientKnownRequestError(
      'Transaction failed due to a write conflict or a deadlock.',
      { code: 'P2034', clientVersion: 'planted' },
    ),
    new Prisma.PrismaClientKnownRequestError(
      'Raw query failed. Code: `40001`. Message: `could not serialize access due to read/write dependencies among transactions`',
      {
        code: 'P2010',
        clientVersion: 'planted',
        meta: {
          code: '40001',
          message: 'could not serialize access due to read/write dependencies among transactions',
        },
      },
    ),
    Object.assign(new Error('Database was pristine'), {
      message:
        'Transaction failed: could not serialize access due to read/write dependencies among transactions (SQLSTATE 40001)',
    }),
  ];
  it.each(planted.map((error, i) => [i, error]))(
    'case %i answers the one plain sentence and nothing else',
    (_i, error) => {
      expect(isSerializationConflict(error)).toBe(true);
      expect(refusalMessage(error)).toBe(SERIALIZATION_RETRY_MESSAGE);
      expect(SERIALIZATION_RETRY_MESSAGE).toBe(
        'Another change was written at the same moment. Nothing was changed. Run the same command again.',
      );
    },
  );
  it.each([
    new Error('connect ECONNREFUSED'),
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed.', {
      code: 'P2002',
      clientVersion: 'planted',
    }),
    new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `42703`.', {
      code: 'P2010',
      clientVersion: 'planted',
      meta: { code: '42703', message: 'column does not exist' },
    }),
  ])('a %s is not a serialization conflict and keeps the generic line', (error) => {
    expect(isSerializationConflict(error)).toBe(false);
    expect(refusalMessage(error)).toBe(
      'Erasure failed; transaction rolled back. Check database availability and retry the dry run.',
    );
  });
  it('never echoes the raw database text of the conflict', () => {
    for (const error of planted)
      for (const raw of ['could not serialize access', 'SQLSTATE', '40001'])
        expect(refusalMessage(error)).not.toContain(raw);
  });
  it('refusals keep their own message', () => {
    expect(refusalMessage(new ErasureRefusal('User not found.'))).toBe('User not found.');
  });
});

describe('operator erase-person CLI', () => {
  it('defaults to dry-run', () => {
    expect(
      parseArguments([
        'erase-person',
        '--user',
        'fictional-person',
        '--workspace',
        'fictional-workspace',
      ]),
    ).toEqual({
      user: 'fictional-person',
      workspace: 'fictional-workspace',
      apply: false,
      allWorkspaces: false,
      holdCheck: undefined,
    });
  });
  it('recognizes only explicit apply and all-workspaces flags', () => {
    expect(
      parseArguments([
        'erase-person',
        '--user',
        'fictional-person',
        '--workspace',
        'fictional-workspace',
        '--apply',
        '--all-workspaces',
        '--hold-check',
        'none-found',
      ]),
    ).toMatchObject({ apply: true, allWorkspaces: true, holdCheck: 'none-found' });
  });
  it.each([
    ['erase-person', '--apply', '--apply'],
    ['erase-person', '--user'],
    ['erase-person', '--user', '--apply'],
    ['erase-person', '--apply=true'],
    ['erase-person', '--user', 'one', '--user', 'two'],
    ['other-command'],
  ])('refuses ambiguous arguments %j', (...args) => {
    expect(() => parseArguments(args)).toThrow();
  });
});
