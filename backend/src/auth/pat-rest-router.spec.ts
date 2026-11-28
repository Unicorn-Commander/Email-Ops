import { Controller, Get, INestApplication, Post } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PassportModule } from '@nestjs/passport';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { PatService } from './pat.service';

// Same decorators/shape as MailController's send routes.
@Controller('workspaces/:workspaceId/mail')
class MailProbe {
  @Post(':mailboxId/compose') compose() {
    return { ok: 1 };
  }
  @Post(':mailboxId/scheduled-sends') sched() {
    return { ok: 1 };
  }
  @Get(':mailboxId/threads') threads() {
    return { ok: 1 };
  }
}

describe('PAT REST scope through a real Nest/Express router (EO-PATSCOPE-1 F1)', () => {
  let app: INestApplication;
  let base: string;
  let scopes: string[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [PassportModule.register({ defaultStrategy: 'jwt' })],
      controllers: [MailProbe],
      providers: [
        JwtAuthGuard,
        { provide: ConfigService, useValue: { get: () => undefined } },
        {
          provide: PatService,
          useValue: {
            resolvePatRecord: async () => ({
              id: 'p1',
              user: { id: 'u1', email: 'owner@example.com' },
              scopes,
              // A current token (EO-TOK-2/3): it expires and is bound to one workspace.
              expiresAt: '2099-01-01T00:00:00.000Z',
              workspaceId: 'ws1',
              revokedAt: null,
            }),
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    const guard = module.get(JwtAuthGuard);
    app.useGlobalGuards(guard);
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });
  afterAll(async () => app?.close());

  const call = async (method: string, path: string) =>
    (
      await fetch(`${base}/api/v1/workspaces/ws1/mail/mb1/${path}`, {
        method,
        headers: { authorization: 'Bearer eo_pat_ABCDEFGHJKMN' },
      })
    ).status;

  it.each(['compose', 'Compose', 'COMPOSE', 'scheduled-sends', 'Scheduled-Sends'])(
    'mail:write PAT -> 403 on POST %s (case variants cannot dodge the send rule)',
    async (seg) => {
      scopes = ['mail:write'];
      expect(await call('POST', seg)).toBe(403);
    },
  );

  it.each(['compose', 'Compose', 'COMPOSE', 'Scheduled-Sends'])(
    'agent-inbox:approve PAT can POST %s',
    async (seg) => {
      scopes = ['agent-inbox:approve'];
      expect(await call('POST', seg)).toBe(201);
    },
  );

  it('mail:read PAT reads threads', async () => {
    scopes = ['mail:read'];
    expect(await call('GET', 'THREADS')).toBe(200);
  });
});
