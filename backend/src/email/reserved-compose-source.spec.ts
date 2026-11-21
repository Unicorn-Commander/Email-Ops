import { ForbiddenException } from '@nestjs/common';
import { EmailService } from './email.service';
import { EmailOpsTools } from '../mcp/mcp.tools';
import { MailController } from '../mail/mail.controller';
import {
  composeCallerFromUser,
  readTrustedComposeSources,
  reservedComposeRefusal,
  reservedSourceGranted,
} from './reserved-compose-source';

/**
 * Reserved first-party compose sources (email-ops-client, customer-ops, and any
 * value added through EMAIL_OPS_TRUSTED_COMPOSE_SOURCES) are not a caller-supplied
 * capability. A PAT, MCP agent, or other agent principal that names one must not
 * queue mail. The human web lane and the matching federation actor still may.
 */
describe('reserved first-party compose sources', () => {
  const trusted = readTrustedComposeSources('email-ops-client,customer-ops');

  it('keeps the historical default set and does not invent a new env default', () => {
    expect([...readTrustedComposeSources(undefined)]).toEqual(['email-ops-client', 'customer-ops']);
  });

  it('grants a reserved source to the human web session and to the matching federation actor', () => {
    expect(reservedSourceGranted('email-ops-client', trusted, { kind: 'human-web' }, true)).toBe(
      true,
    );
    expect(
      reservedSourceGranted(
        'customer-ops',
        trusted,
        { kind: 'federation', actor: 'customer-ops' },
        false,
      ),
    ).toBe(true);
    expect(
      reservedComposeRefusal(
        'customer-ops',
        { kind: 'federation', actor: 'customer-ops' },
        false,
        trusted,
      ),
    ).toBeNull();
  });

  it('refuses a reserved source named by a PAT, MCP agent, or the wrong federation actor', () => {
    expect(reservedSourceGranted('email-ops-client', trusted, { kind: 'agent' }, false)).toBe(
      false,
    );
    expect(reservedComposeRefusal('email-ops-client', { kind: 'agent' }, false, trusted)).toMatch(
      /reserved/i,
    );
    expect(
      reservedSourceGranted(
        'email-ops-client',
        trusted,
        { kind: 'federation', actor: 'customer-ops' },
        false,
      ),
    ).toBe(false);
    // A registered agent's own key is not reserved, so the autonomy matrix stays the decider.
    expect(reservedSourceGranted('desk-agent', trusted, { kind: 'agent' }, false)).toBe(false);
    expect(reservedComposeRefusal('desk-agent', { kind: 'agent' }, false, trusted)).toBeNull();
  });

  it('classifies a PAT as an agent and customer-ops federation from the verified actor', () => {
    expect(
      composeCallerFromUser({
        __patAuth: {
          id: 'pat-1',
          scopes: ['agent-inbox:approve'],
          expiresAt: null,
          revokedAt: null,
        },
      }),
    ).toEqual({ kind: 'agent' });
    expect(
      composeCallerFromUser({
        __isFederationActor: true,
        __federationActor: 'customer-ops',
      }),
    ).toEqual({ kind: 'federation', actor: 'customer-ops' });
    expect(composeCallerFromUser({ __humanSession: true })).toEqual({ kind: 'human-web' });
  });

  it('PAT compose_email mode=send naming email-ops-client is refused and queues nothing', async () => {
    const composeEmail = jest.fn();
    const tools = new EmailOpsTools(
      { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-fictional') } as any,
      { composeEmail } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const pat = {
      __ucUid: 'fictional-pat',
      __entitlements: ['email-ops'],
      __patAuth: {
        id: 'pat-row-1',
        scopes: ['mail:write', 'agent-inbox:approve'],
        expiresAt: null,
        revokedAt: null,
      },
    };
    await expect(
      tools.composeEmail(pat as any, {
        workspace_id: 'ws-fictional',
        to_address: 'person@example.com',
        subject: 'Spoofed client send',
        body: 'Must not leave.',
        mode: 'send',
        external_source: 'email-ops-client',
        external_ref: 'spoof-1',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(composeEmail).not.toHaveBeenCalled();
  });

  it('customer-ops federation still composes as that verified actor, not from args alone', async () => {
    const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', status: 'sent', mode: 'send' });
    const tools = new EmailOpsTools(
      { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-fictional') } as any,
      { composeEmail } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await tools.composeEmail(
      {
        __ucUid: 'federation:customer-ops',
        __entitlements: ['email-ops', 'customer-ops'],
        __isFederationActor: true,
        __federationActor: 'customer-ops',
      } as any,
      {
        workspace_id: 'ws-fictional',
        to_address: 'person@example.com',
        subject: 'Federation send',
        body: 'Allowed.',
        mode: 'send',
        external_source: 'customer-ops',
        external_ref: 'fed-1',
      },
    );
    expect(composeEmail).toHaveBeenCalledWith(
      'ws-fictional',
      'federation:customer-ops',
      expect.objectContaining({
        externalSource: 'customer-ops',
        draftedBy: 'customer-ops',
        composeCaller: { kind: 'federation', actor: 'customer-ops' },
        mode: 'send',
      }),
    );
  });

  it('customer-ops federation naming email-ops-client is refused and queues nothing', async () => {
    const composeEmail = jest.fn();
    const tools = new EmailOpsTools(
      { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-fictional') } as any,
      { composeEmail } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(
      tools.composeEmail(
        {
          __ucUid: 'federation:customer-ops',
          __entitlements: ['email-ops', 'customer-ops'],
          __isFederationActor: true,
          __federationActor: 'customer-ops',
        } as any,
        {
          workspace_id: 'ws-fictional',
          to_address: 'person@example.com',
          subject: 'Wrong reserved source',
          body: 'Must not leave.',
          mode: 'send',
          external_source: 'email-ops-client',
          external_ref: 'fed-spoof-1',
        },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(composeEmail).not.toHaveBeenCalled();
  });

  it('a registered agent key still reaches compose so the autonomy matrix can run', async () => {
    const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', status: 'pending_approval' });
    const tools = new EmailOpsTools(
      { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-fictional') } as any,
      { composeEmail } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await tools.composeEmail(
      {
        __ucUid: 'fictional-agent-user',
        __entitlements: ['email-ops'],
        __patAuth: {
          id: 'pat-agent',
          scopes: ['mail:write', 'agent-inbox:approve'],
          expiresAt: null,
          revokedAt: null,
        },
      } as any,
      {
        workspace_id: 'ws-fictional',
        to_address: 'person@example.com',
        subject: 'Agent send',
        body: 'Matrix decides.',
        mode: 'send',
        external_source: 'desk-agent',
        external_ref: 'agent-1',
      },
    );
    expect(composeEmail).toHaveBeenCalledWith(
      'ws-fictional',
      'fictional-agent-user',
      expect.objectContaining({
        externalSource: 'desk-agent',
        draftedBy: 'desk-agent',
        composeCaller: { kind: 'agent' },
      }),
    );
  });

  it('the human web compose lane still sets email-ops-client and a human caller', async () => {
    const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', status: 'sent' });
    const controller = new MailController({ composeEmail } as unknown as EmailService);
    await controller.compose(
      'ws-fictional',
      { id: 'human-1', __ucUid: 'human-1', __humanSession: true } as any,
      'mailbox-1',
      { to_address: 'person@example.com', subject: 'Hello', body: 'From the web.' } as any,
    );
    expect(composeEmail).toHaveBeenCalledWith(
      'ws-fictional',
      'human-1',
      expect.objectContaining({
        externalSource: 'email-ops-client',
        draftedBy: null,
        composeCaller: { kind: 'human-web' },
        mode: 'send',
      }),
      true,
    );
  });

  it('service refuses a declared agent caller that names email-ops-client before any write', async () => {
    const withWorkspace = jest.fn();
    const service = new EmailService({ withWorkspace } as any, {} as any, {} as any, {} as any);
    await expect(
      service.composeEmail('ws-fictional', 'fictional-pat', {
        contactId: null,
        toAddress: 'person@example.com',
        subject: 'Spoof',
        body: 'No.',
        mode: 'send',
        externalSource: 'email-ops-client',
        externalRef: 'spoof-service',
        composeCaller: { kind: 'agent' },
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(withWorkspace).not.toHaveBeenCalled();
  });
});
