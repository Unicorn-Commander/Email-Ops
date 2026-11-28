import {
  describeAccessList,
  resolveUserAccess,
  __resetAccessListCacheForTests,
} from './access-list';
import { WorkspaceRole } from '@prisma/client';

/**
 * The SSO access list gates "who can sign into Email-Ops at all" + the role on
 * first JIT (SUITE-IDENTITY §D5). Exact match wins; then domain wildcard; else
 * NOT authorized.
 */
describe('resolveUserAccess', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  beforeEach(() => {
    __resetAccessListCacheForTests();
    process.env.EMAIL_OPS_ACCESS_LIST =
      'aaron@magicunicorn.tech:OWNER,shafenkhan@users.noreply.github.com:OWNER,*@magicunicorn.tech:MEMBER';
  });
  afterEach(() => {
    delete process.env.EMAIL_OPS_ACCESS_LIST;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    __resetAccessListCacheForTests();
  });

  it('exact match wins (OWNER)', () => {
    const r = resolveUserAccess('aaron@magicunicorn.tech');
    expect(r.allowed).toBe(true);
    expect(r.role).toBe(WorkspaceRole.OWNER);
  });

  it('domain wildcard grants MEMBER', () => {
    const r = resolveUserAccess('someone@magicunicorn.tech');
    expect(r.allowed).toBe(true);
    expect(r.role).toBe(WorkspaceRole.MEMBER);
  });

  it('a non-listed user is NOT authorized (the intentional gate)', () => {
    const r = resolveUserAccess('stranger@example.com');
    expect(r.allowed).toBe(false);
  });

  it('no email => not authorized', () => {
    expect(resolveUserAccess(undefined).allowed).toBe(false);
    expect(resolveUserAccess(null).allowed).toBe(false);
  });

  it('falls back to the legacy map when the env is unset', () => {
    delete process.env.EMAIL_OPS_ACCESS_LIST;
    process.env.NODE_ENV = 'development';
    __resetAccessListCacheForTests();
    const r = resolveUserAccess('aaron@magicunicorn.tech');
    expect(r.allowed).toBe(true);
    expect(r.role).toBe(WorkspaceRole.OWNER);
  });

  it.each(['', '   '])(
    'an explicitly empty list %p denies everyone in every environment',
    (raw) => {
      for (const env of ['development', 'test', 'production']) {
        process.env.EMAIL_OPS_ACCESS_LIST = raw;
        process.env.NODE_ENV = env;
        __resetAccessListCacheForTests();
        expect(resolveUserAccess('aaron@magicunicorn.tech').allowed).toBe(false);
      }
    },
  );

  it('honours a SET list in production exactly as elsewhere', () => {
    process.env.NODE_ENV = 'production';
    __resetAccessListCacheForTests();
    expect(resolveUserAccess('aaron@magicunicorn.tech').role).toBe(WorkspaceRole.OWNER);
    expect(resolveUserAccess('someone@example.com').allowed).toBe(false);
  });

  it('denies JIT when the access list is unset in production', () => {
    delete process.env.EMAIL_OPS_ACCESS_LIST;
    process.env.NODE_ENV = 'production';
    __resetAccessListCacheForTests();
    expect(describeAccessList()).toEqual({
      source: 'unset EMAIL_OPS_ACCESS_LIST in production (deny-all)',
      ruleCount: 0,
    });
    expect(resolveUserAccess('aaron@magicunicorn.tech').allowed).toBe(false);
    expect(resolveUserAccess('shafenkhan@users.noreply.github.com').allowed).toBe(false);
  });
});
