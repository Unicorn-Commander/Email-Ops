import { randomUUID } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { KeycloakBrokerService } from './keycloak-broker.service';
import { decrypt, encrypt } from '../connected-accounts/crypto';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl || !databaseUrl.includes('host=')) {
  throw new Error('calendar integration requires scratch PostgreSQL over a Unix socket');
}
process.env.DATABASE_URL = databaseUrl;
process.env.ADMIN_DATABASE_URL = databaseUrl;

const issuer = 'https://auth.example.com/realms/test';
const encryptionKey = Buffer.alloc(32, 12).toString('base64');
const config = {
  get: (name: string) =>
    (
      ({
        KEYCLOAK_URL: 'https://auth.example.com',
        KEYCLOAK_REALM: 'test',
        KEYCLOAK_CLIENT_ID: 'email-ops',
        KEYCLOAK_CLIENT_SECRET: 'fictional-client-secret',
      }) as Record<string, string>
    )[name],
} as any;

describe('calendar refresh rotation against application PostgreSQL role', () => {
  let prisma: PrismaService;
  let auth: AuthService;
  let brokerA: KeycloakBrokerService;
  let brokerB: KeycloakBrokerService;
  let userId: string;
  let session: string;

  const response = (status: number, body: Record<string, unknown>) =>
    ({
      ok: status === 200,
      status,
      text: async () => JSON.stringify(body),
    }) as any;

  beforeAll(async () => {
    process.env.CONNECTED_ACCOUNT_ENC_KEY = encryptionKey;
    prisma = new PrismaService();
    await prisma.$connect();
    auth = new AuthService(new JwtService({ secret: 'fictional-local-signing-key' }), prisma);
    brokerA = new KeycloakBrokerService(config, auth);
    brokerB = new KeycloakBrokerService(config, auth);
  });

  beforeEach(async () => {
    userId = randomUUID();
    const user = await prisma.user.create({
      data: {
        id: userId,
        email: `${userId}@example.com`,
        username: `calendar-${userId}`,
        keycloakId: `person-${userId}`,
        isActive: true,
        kcRefreshTokenEnc: encrypt({ refresh_token: 'initial-fictional-refresh' }),
        kcRefreshUpdatedAt: new Date(),
      },
    });
    session = (await auth.generateTokenForUser(user, issuer)).access_token;
  });

  afterEach(async () => {
    await prisma.user.delete({ where: { id: userId } });
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.$disconnect();
    delete process.env.CONNECTED_ACCOUNT_ENC_KEY;
  });

  const revalidate = () => auth.calendarSessionUser(session, issuer);

  it('parallel_refresh_rotation_one_retry', async () => {
    let entered = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    global.fetch = jest.fn(async (_url, init) => {
      const body = new URLSearchParams(init.body as string);
      const refresh = body.get('refresh_token');
      if (refresh === 'initial-fictional-refresh') {
        entered++;
        if (entered === 2) release();
        await barrier;
        return entered === 2 && (global.fetch as jest.Mock).mock.calls.length === 2
          ? response(200, { access_token: 'source-a', refresh_token: 'rotation-a' })
          : response(400, { error: 'invalid_grant' });
      }
      if (refresh === 'rotation-a')
        return response(200, { access_token: 'source-b', refresh_token: 'rotation-b' });
      throw new Error('unexpected refresh fixture');
    }) as any;
    const results = await Promise.allSettled([
      brokerA.refreshCalendarPerson(userId, revalidate),
      brokerB.refreshCalendarPerson(userId, revalidate),
    ]);
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(decrypt<{ refresh_token: string }>(stored.kcRefreshTokenEnc!).refresh_token).toBe(
      'rotation-b',
    );
  });

  it('rotation_cas_conflict_is_bounded', async () => {
    const before = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(
      await auth.rotateKcRefreshToken(
        userId,
        before.kcRefreshTokenEnc!,
        before.kcRefreshUpdatedAt,
        'winner',
      ),
    ).toBe(true);
    expect(
      await auth.rotateKcRefreshToken(
        userId,
        before.kcRefreshTokenEnc!,
        before.kcRefreshUpdatedAt,
        'loser',
      ),
    ).toBe(false);
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(decrypt<{ refresh_token: string }>(stored.kcRefreshTokenEnc!).refresh_token).toBe(
      'winner',
    );

    const realRotate = auth.rotateKcRefreshToken.bind(auth);
    let conflicts = 0;
    jest.spyOn(auth, 'rotateKcRefreshToken').mockImplementation(async (id, ciphertext, at) => {
      conflicts++;
      expect(await realRotate(id, ciphertext, at, `competing-${conflicts}`)).toBe(true);
      return false;
    });
    global.fetch = jest.fn(async () => response(200, {
      access_token: 'fictional-source', refresh_token: 'losing-rotation',
    })) as any;
    await expect(brokerA.refreshCalendarPerson(userId, revalidate)).rejects.toMatchObject({
      status: 503, code: 'calendar_identity_unavailable',
    });
    expect(conflicts).toBe(2);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(decrypt<{ refresh_token: string }>(after.kcRefreshTokenEnc!).refresh_token).toBe('competing-2');
  });

  it('logout_during_refresh_no_restore', async () => {
    let started!: () => void;
    let finish!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    global.fetch = jest.fn(async () => {
      started();
      await pending;
      return response(200, { access_token: 'source', refresh_token: 'rotated-after-logout' });
    }) as any;
    const refresh = brokerA.refreshCalendarPerson(userId, revalidate);
    await entered;
    await auth.clearKcRefreshTokenForSession(session, issuer);
    finish();
    await expect(refresh).rejects.toMatchObject({ status: 401 });
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(stored.kcRefreshTokenEnc).toBeNull();
  });

  it('rotated_token_persisted_before_exchange', async () => {
    global.fetch = jest.fn(async (_url, init) => {
      const body = new URLSearchParams(init.body as string);
      if (body.get('grant_type') === 'refresh_token') {
        return response(200, {
          access_token: 'fictional-source-access',
          refresh_token: 'new-fictional-refresh',
        });
      }
      const stored = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      expect(decrypt<{ refresh_token: string }>(stored.kcRefreshTokenEnc!).refresh_token).toBe(
        'new-fictional-refresh',
      );
      return response(200, {
        access_token: 'fictional-exchanged-access',
        issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        token_type: 'Bearer',
        expires_in: 300,
      });
    }) as any;
    const source = await brokerA.refreshCalendarPerson(userId, revalidate);
    await brokerA.exchangeCalendarPerson(source, 'calendar:read');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const exchange = (global.fetch as jest.Mock).mock.calls[1][1];
    expect(new URLSearchParams(exchange.body).get('subject_token')).toBe(source);
    expect(new URLSearchParams(exchange.body).get('audience')).toBe('calendar-ops');
  });
});
