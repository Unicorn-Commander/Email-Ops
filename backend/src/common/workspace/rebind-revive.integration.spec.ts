import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { MembershipStatus, WorkspaceRole } from '@prisma/client';
import { AuthService } from '../../auth/auth.service';
import { __resetAccessListCacheForTests } from '../../auth/access-list';
import { CalendarBridgeClient } from '../../calendar/calendar-bridge.client';
import { MemberRemovalService } from '../../provisioning/member-removal.service';
import { WorkspaceProvisioningService } from '../../workspaces/workspace-provisioning.service';
import { Harness, openHarness, ZONES } from '../../../test/removed-member-harness';
import { MembershipService } from './membership.service';

/** EO-REBIND-1: real PostgreSQL, runtime role, no HTTP or identity-provider calls. */
describe.each(ZONES)('EO-REBIND-1 removal fences (%s)', (zone) => {
  let h: Harness;
  const userIds: string[] = [];
  async function testUser(name: string, opts: { local?: boolean } = {}) {
    const user = await h.user(name, { ...opts, email: `${name}-${randomUUID()}@example.com` });
    userIds.push(user.id);
    return user;
  }
  const envNames = ['EMAIL_OPS_ALLOW_KEYCLOAK_REBIND', 'EMAIL_OPS_ACCESS_LIST'];
  const saved = envNames.map((name) => process.env[name]);

  beforeAll(async () => {
    h = await openHarness('rebind');
    process.env.EMAIL_OPS_ALLOW_KEYCLOAK_REBIND = 'true';
    process.env.EMAIL_OPS_ACCESS_LIST = 'nobody@example.com:OWNER';
    __resetAccessListCacheForTests();
    jest.spyOn(global, 'fetch').mockImplementation(async () => {
      throw new Error('Network is forbidden in EO-REBIND-1 tests');
    });
  });
  afterAll(async () => {
    envNames.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
    __resetAccessListCacheForTests();
    jest.restoreAllMocks();
    if (h) await h.admin.user.deleteMany({ where: { id: { in: userIds } } });
    await h?.close();
  });

  async function world() {
    const prisma = await h.runtime(zone);
    const config = new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' });
    return {
      prisma,
      auth: new AuthService(new JwtService(), prisma),
      removal: new MemberRemovalService(
        prisma,
        { revokeKey: jest.fn() } as unknown as CalendarBridgeClient,
        config,
      ),
    };
  }

  it.each(['entitled', 'bootstrap'])(
    'R1: rebind carries a removed old subject through %s sign-in',
    async (signIn) => {
      const { prisma, auth, removal } = await world();
      const org = randomUUID();
      const ws = await h.workspace({ org });
      const user = await testUser('mira');
      const oldKey = user.keycloakId!;
      const newKey = `kc-new-${randomUUID()}`;
      await h.member(ws, oldKey, WorkspaceRole.ADMIN);
      await removal.remove(ws, oldKey);
      const revoked = await h.row(ws, oldKey);

      const rebound = await auth.validateKeycloakUser(newKey, {
        email: user.email,
        email_verified: true,
      });
      if (signIn === 'entitled') {
        await new WorkspaceProvisioningService(prisma).ensureEntitledWorkspace({
          user: rebound,
          entitlement: { orgId: org, role: 'owner' },
        });
      }
      process.env.EMAIL_OPS_ACCESS_LIST = `${user.email}:OWNER`;
      __resetAccessListCacheForTests();
      const bootstrap = new MembershipService(
        prisma,
        new ConfigService({
          DEFAULT_WORKSPACE_ID: ws,
          EMAIL_OPS_TENANCY_ENABLED: 'true',
          EMAIL_OPS_BOOTSTRAP_DOMAINS: user.email.split('@')[1],
        }),
      );
      if (signIn === 'bootstrap') await bootstrap.ensureSeededMembership(rebound);
      expect(await h.row(ws, newKey)).toEqual(revoked);
      expect(await h.row(ws, oldKey)).toBeNull();
      expect(rebound.id).toBe(user.id);
    },
  );

  it('R1: a conflicting destination rolls back the identity and every membership', async () => {
    const { auth } = await world();
    const ws = await h.workspace();
    const user = await testUser('collision');
    const newKey = `kc-collision-${randomUUID()}`;
    await h.member(ws, user.keycloakId!, WorkspaceRole.MEMBER, MembershipStatus.REVOKED);
    await h.member(ws, newKey);
    await expect(
      auth.validateKeycloakUser(newKey, {
        email: user.email,
        email_verified: true,
      }),
    ).rejects.toThrow();
    expect((await h.admin.user.findUniqueOrThrow({ where: { id: user.id } })).keycloakId).toBe(
      user.keycloakId,
    );
    expect((await h.row(ws, user.keycloakId!))?.status).toBe('REVOKED');
    expect((await h.row(ws, newKey))?.status).toBe('ACTIVE');
  });
});
