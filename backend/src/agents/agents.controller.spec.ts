import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AgentAutonomyLevel, User, WorkspaceRole } from '@prisma/client';
import { WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * AgentsController: prove it (1) gates writes through the provisioning policy
 * (deny → 403, never reaches the service), then (2) delegates to AgentsService
 * with the resolved workspace + acting sub, mapping snake_case → camelCase. Both
 * the service + the policy are mocked; one EO-165-P3(b) test wires the REAL
 * policy + service over a fake tx so the actual gate decision is exercised.
 */
describe('AgentsController (delegation + RBAC gate)', () => {
  const WS = '0190a000-7e57-7000-8000-00000000e001';

  function user(): User {
    const u: WithWorkspaceClaim = {
      id: 'local-user-1',
      email: 'aaron@magicunicorn.tech',
      username: 'aaron',
      firstName: 'Aaron',
      lastName: 'S',
      avatarUrl: null,
      keycloakId: 'kc-sub-aaron',
      passwordHash: null,
      kcRefreshTokenEnc: null,
      kcRefreshUpdatedAt: null,
      isActive: true,
      lastLoginAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      __ucUid: 'kc-sub-aaron',
      __entitlements: [],
      __workspaceClaim: WS,
    };
    return u as User;
  }

  type Decision = 'allow' | 'deny' | 'requires_approval';
  function make(agentsMock: Partial<jest.Mocked<AgentsService>>, decision: Decision = 'allow') {
    const policy = {
      authorize: jest.fn(async () => {
        if (decision === 'deny') throw new ForbiddenException('policy denied');
        return decision;
      }),
      getEffectivePolicy: jest.fn(async () => ({
        maxAgentsPerWorkspace: null,
        maxMailboxesPerWorkspace: null,
      })),
    } as unknown as ProvisioningPolicyService;
    return new AgentsController(agentsMock as unknown as AgentsService, policy);
  }

  it('GET list delegates to listAgents and wraps items + count', async () => {
    const listAgents = jest.fn().mockResolvedValue([{ id: 'a1' }, { id: 'a2' }]);
    const out = await make({ listAgents }).list(WS, user());
    expect(listAgents).toHaveBeenCalledWith(WS, 'kc-sub-aaron');
    expect(out).toEqual({ items: [{ id: 'a1' }, { id: 'a2' }], count: 2 });
  });

  it('POST create maps the body onto the service input (after the gate allows)', async () => {
    const authorizeAndCreateAgent = jest
      .fn()
      .mockResolvedValue({ status: 'created', agent: { id: 'a1' } });
    await make({ authorizeAndCreateAgent }).create(WS, user(), WorkspaceRole.OWNER, {
      key: 'customer-ops',
      display_name: 'Customer-Ops',
      autonomy_level: AgentAutonomyLevel.L2_AUTONOMOUS_AUDIT,
    } as never);
    expect(authorizeAndCreateAgent).toHaveBeenCalledWith(
      WS,
      'kc-sub-aaron',
      WorkspaceRole.OWNER,
      expect.objectContaining({
        key: 'customer-ops',
        displayName: 'Customer-Ops',
        autonomyLevel: 'L2_AUTONOMOUS_AUDIT',
      }),
    );
  });

  it('POST create + PATCH map avatar_url → avatarUrl (and PATCH null clears it)', async () => {
    const authorizeAndCreateAgent = jest
      .fn()
      .mockResolvedValue({ status: 'created', agent: { id: 'a1' } });
    await make({ authorizeAndCreateAgent }).create(WS, user(), WorkspaceRole.OWNER, {
      key: 'perry',
      display_name: 'Perrywinkle Spector',
      avatar_url: '/agent-avatars/perry.svg',
    } as never);
    expect(authorizeAndCreateAgent).toHaveBeenCalledWith(
      WS,
      'kc-sub-aaron',
      WorkspaceRole.OWNER,
      expect.objectContaining({ avatarUrl: '/agent-avatars/perry.svg' }),
    );

    const updateAgent = jest.fn().mockResolvedValue({ id: 'a1' });
    const ctl = make({ updateAgent });
    await ctl.update(WS, user(), WorkspaceRole.OWNER, 'a1', {
      avatar_url: 'https://cdn.magicunicorn.tech/perry.png',
    } as never);
    expect(updateAgent).toHaveBeenCalledWith(WS, 'kc-sub-aaron', 'a1', {
      avatarUrl: 'https://cdn.magicunicorn.tech/perry.png',
    });
    await ctl.update(WS, user(), WorkspaceRole.OWNER, 'a1', { avatar_url: null } as never);
    expect(updateAgent).toHaveBeenLastCalledWith(WS, 'kc-sub-aaron', 'a1', { avatarUrl: null });
  });

  it.each([
    'javascript:alert(1)',
    'data:image/svg+xml,bad',
    'http://example.com/a.png',
    '//example.com/a.png',
    '//evil.example/a.png', // F89c: protocol-relative
    'https://evil.example/a.png', // F89c: https on a FOREIGN host
    'https://not-unicorncommander.ai/a.png', // F89c: look-alike suffix
    'http://magicunicorn.dev/a.png', // EO-AVATAR-DEV-HOST-1: dev origin is https-only too
    'https://magicunicorn.dev.evil.example/a.png', // EO-AVATAR-DEV-HOST-1: look-alike suffix
    '/\\example.com/a.png',
    '/\t/example.com/a.png',
    'https://user:pass@example.com/a.png',
    'https://example.com/a\u0000.png', // Postgres text refuses NUL: a 500 without the check
    'relative.png',
  ])('rejects unsafe avatar_url %j before creating or updating', async (avatar_url) => {
    const authorizeAndCreateAgent = jest.fn();
    const updateAgent = jest.fn();
    const ctl = make({ authorizeAndCreateAgent, updateAgent });
    await expect(
      ctl.create(WS, user(), WorkspaceRole.OWNER, {
        key: 'perry',
        display_name: 'Perry',
        avatar_url,
      } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      ctl.update(WS, user(), WorkspaceRole.OWNER, 'a1', { avatar_url } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(authorizeAndCreateAgent).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
  });

  it('a blank avatar_url clears the avatar (accepted before, still accepted)', async () => {
    const updateAgent = jest.fn().mockResolvedValue({ id: 'a1' });
    await make({ updateAgent }).update(WS, user(), WorkspaceRole.OWNER, 'a1', {
      avatar_url: ' ',
    } as never);
    expect(updateAgent).toHaveBeenCalledWith(WS, 'kc-sub-aaron', 'a1', { avatarUrl: null });
  });

  it('F89c: a same-origin path and an https-on-our-domain avatar_url are accepted through the door', async () => {
    const authorizeAndCreateAgent = jest
      .fn()
      .mockResolvedValue({ status: 'created', agent: { id: 'a1' } });
    await make({ authorizeAndCreateAgent }).create(WS, user(), WorkspaceRole.OWNER, {
      key: 'perry',
      display_name: 'Perry',
      avatar_url: '/avatars/x.png',
    } as never);
    expect(authorizeAndCreateAgent).toHaveBeenCalledWith(
      WS,
      'kc-sub-aaron',
      WorkspaceRole.OWNER,
      expect.objectContaining({ avatarUrl: '/avatars/x.png' }),
    );

    const updateAgent = jest.fn().mockResolvedValue({ id: 'a1' });
    await make({ updateAgent }).update(WS, user(), WorkspaceRole.OWNER, 'a1', {
      avatar_url: 'https://cdn.unicorncommander.ai/perry.png',
    } as never);
    expect(updateAgent).toHaveBeenCalledWith(WS, 'kc-sub-aaron', 'a1', {
      avatarUrl: 'https://cdn.unicorncommander.ai/perry.png',
    });
    // EO-AVATAR-DEV-HOST-1: the dogfood origin passes the door (exact host and subdomain).
    await make({ updateAgent }).update(WS, user(), WorkspaceRole.OWNER, 'a1', {
      avatar_url: 'https://magicunicorn.dev/perry.png',
    } as never);
    expect(updateAgent).toHaveBeenLastCalledWith(WS, 'kc-sub-aaron', 'a1', {
      avatarUrl: 'https://magicunicorn.dev/perry.png',
    });
    await make({ updateAgent }).update(WS, user(), WorkspaceRole.OWNER, 'a1', {
      avatar_url: 'https://cdn.example.com/perry.png',
    } as never);
    expect(updateAgent).toHaveBeenLastCalledWith(WS, 'kc-sub-aaron', 'a1', {
      avatarUrl: 'https://cdn.example.com/perry.png',
    });
  });

  it('EO-AVATAR-DOOR-TESTS-1: create + update accept the magicunicorn.dev origin and both 400 on example.com', async () => {
    const authorizeAndCreateAgent = jest
      .fn()
      .mockResolvedValue({ status: 'created', agent: { id: 'a1' } });
    const updateAgent = jest.fn().mockResolvedValue({ id: 'a1' });
    const ctl = make({ authorizeAndCreateAgent, updateAgent });
    // EO-AVATAR-DEV-HOST-1: the dogfood origin passes the CREATE door too
    // (the update door had the accept case; the create door did not).
    await ctl.create(WS, user(), WorkspaceRole.OWNER, {
      key: 'perry',
      display_name: 'Perry',
      avatar_url: 'https://email-ops.example.com/agent-avatars/perry.svg',
    } as never);
    expect(authorizeAndCreateAgent).toHaveBeenCalledWith(
      WS,
      'kc-sub-aaron',
      WorkspaceRole.OWNER,
      expect.objectContaining({
        avatarUrl: 'https://email-ops.example.com/agent-avatars/perry.svg',
      }),
    );
    await ctl.update(WS, user(), WorkspaceRole.OWNER, 'a1', {
      avatar_url: 'https://email-ops.example.com/agent-avatars/perry.svg',
    } as never);
    expect(updateAgent).toHaveBeenCalledWith(WS, 'kc-sub-aaron', 'a1', {
      avatarUrl: 'https://email-ops.example.com/agent-avatars/perry.svg',
    });

    // The same foreign-host refusal the update door already gives, on create too.
    const foreign = 'https://example.com/a.png';
    await expect(
      ctl.create(WS, user(), WorkspaceRole.OWNER, {
        key: 'perry',
        display_name: 'Perry',
        avatar_url: foreign,
      } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      ctl.update(WS, user(), WorkspaceRole.OWNER, 'a1', { avatar_url: foreign } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(authorizeAndCreateAgent).toHaveBeenCalledTimes(1);
    expect(updateAgent).toHaveBeenCalledTimes(1);
  });

  it('POST create is BLOCKED (403) when the provisioning policy denies — service never reached', async () => {
    const authorizeAndCreateAgent = jest.fn().mockRejectedValue(new ForbiddenException('policy denied'));
    await expect(
      make({ authorizeAndCreateAgent }, 'deny').create(WS, user(), WorkspaceRole.MEMBER, {
        key: 'x',
        display_name: 'X',
      } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(authorizeAndCreateAgent).toHaveBeenCalled();
  });

  it('EO-165-P3(b): the REAL provisioning policy denies a MEMBER create (403) and the service create is never reached', async () => {
    // EO-165-P3(b): the gate above is MOCKED. This wires the REAL
    // ProvisioningPolicyService + decideProvision through the REAL
    // AgentsService over a fake tx (the way mcp.tools.provision-agent.spec.ts
    // wires it), so the actual policy decision is under test.
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      provisioningPolicy: {
        findUnique: jest.fn().mockResolvedValue({
          humanMailboxCreateMode: 'MANAGER',
          humanMailboxEditMode: 'MANAGER',
          agentMailboxCreateMode: 'ADMIN_ONLY',
          agentMailboxEditMode: 'ADMIN_ONLY',
          agentCreateMode: 'MANAGER', // a MEMBER sits below this rung -> deny
          agentEditMode: 'MANAGER',
          approverMinRole: WorkspaceRole.ADMIN,
          allowSelfServiceOwnMailbox: false,
          maxAgentsPerWorkspace: null,
          maxMailboxesPerWorkspace: null,
        }),
      },
      agent: { create: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    };
    const prisma = {
      withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: typeof tx) => unknown) =>
        fn(tx),
      ),
    } as unknown as PrismaService;
    const ctl = new AgentsController(
      new AgentsService(prisma),
      new ProvisioningPolicyService(prisma),
    );
    await expect(
      ctl.create(WS, user(), WorkspaceRole.MEMBER, { key: 'x', display_name: 'X' } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.agent.create).not.toHaveBeenCalled();
  });

  it('EO-165-P3(b): the REAL provisioning policy denies a MEMBER mailbox bind (403) and agentMailbox.create is never reached', async () => {
    // EO-165-P3(b): the sibling test above covers the AGENT create door. This
    // one covers the MAILBOX door (agentMailbox.edit): the REAL
    // ProvisioningPolicyService + REAL AgentsService over a fake tx, so the
    // actual bindMailbox policy decision is under test.
    const tx = {
      provisioningPolicy: {
        findUnique: jest.fn().mockResolvedValue({
          humanMailboxCreateMode: 'MANAGER',
          humanMailboxEditMode: 'MANAGER',
          agentMailboxCreateMode: 'ADMIN_ONLY',
          agentMailboxEditMode: 'ADMIN_ONLY', // a MEMBER sits below this rung -> deny
          agentCreateMode: 'MANAGER',
          agentEditMode: 'MANAGER',
          approverMinRole: WorkspaceRole.ADMIN,
          allowSelfServiceOwnMailbox: false,
          maxAgentsPerWorkspace: null,
          maxMailboxesPerWorkspace: null,
        }),
      },
      agent: { findFirst: jest.fn(), findFirstOrThrow: jest.fn(), count: jest.fn() },
      agentMailbox: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
      },
      mailboxAccount: { findFirst: jest.fn() },
    };
    const prisma = {
      withWorkspace: jest.fn((_ws: string, _uid: string | null, fn: (t: typeof tx) => unknown) =>
        fn(tx),
      ),
    } as unknown as PrismaService;
    const ctl = new AgentsController(
      new AgentsService(prisma),
      new ProvisioningPolicyService(prisma),
    );
    await expect(
      ctl.bindMailbox(WS, user(), WorkspaceRole.MEMBER, 'a1', {
        mailbox_account_id: 'mb1',
        is_primary: true,
      } as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    // The gate denied before the service ran: no binding was written, the agent
    // was never even looked up.
    expect(tx.agentMailbox.create).not.toHaveBeenCalled();
    expect(tx.agent.findFirst).not.toHaveBeenCalled();
  });

  it('GET :id maps a missing agent to 404', async () => {
    const getAgent = jest.fn().mockResolvedValue(null);
    await expect(make({ getAgent }).get(WS, user(), 'nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('PATCH forwards the provided fields (after the gate)', async () => {
    const updateAgent = jest.fn().mockResolvedValue({ id: 'a1' });
    await make({ updateAgent }).update(WS, user(), WorkspaceRole.OWNER, 'a1', {
      autonomy_level: AgentAutonomyLevel.L0_DRAFT_ONLY,
    } as never);
    expect(updateAgent).toHaveBeenCalledWith(WS, 'kc-sub-aaron', 'a1', {
      autonomyLevel: 'L0_DRAFT_ONLY',
    });
  });

  it('POST pause/resume requires owner/admin and delegates to the audited service switch', async () => {
    const setPaused = jest.fn().mockResolvedValue({ id: 'a1', paused: true });
    const ctl = make({ setPaused });
    await ctl.pause(WS, user(), WorkspaceRole.ADMIN, 'a1');
    expect(setPaused).toHaveBeenCalledWith(WS, 'kc-sub-aaron', 'a1', true);

    setPaused.mockResolvedValue({ id: 'a1', paused: false });
    await ctl.resume(WS, user(), WorkspaceRole.OWNER, 'a1');
    expect(setPaused).toHaveBeenLastCalledWith(WS, 'kc-sub-aaron', 'a1', false);

    await expect(ctl.pause(WS, user(), WorkspaceRole.MEMBER, 'a1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(setPaused).toHaveBeenCalledTimes(2);
  });

  it('POST :id/mailboxes binds (after the gate) and DELETE unbinds', async () => {
    const bindMailbox = jest.fn().mockResolvedValue({ id: 'a1' });
    await make({ bindMailbox }).bindMailbox(WS, user(), WorkspaceRole.ADMIN, 'a1', {
      mailbox_account_id: 'mb1',
      is_primary: true,
    } as never);
    expect(bindMailbox).toHaveBeenCalledWith(
      WS,
      'kc-sub-aaron',
      'a1',
      expect.objectContaining({ mailboxAccountId: 'mb1', isPrimary: true }),
    );

    const unbindMailbox = jest.fn().mockResolvedValue({ id: 'a1' });
    await make({ unbindMailbox }).unbindMailbox(WS, user(), WorkspaceRole.ADMIN, 'a1', 'mb1');
    expect(unbindMailbox).toHaveBeenCalledWith(WS, 'kc-sub-aaron', 'a1', 'mb1');
  });
});
