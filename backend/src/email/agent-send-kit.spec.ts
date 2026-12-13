import { BadRequestException, ConflictException } from '@nestjs/common';
import { AgentActionKind, AgentInboxKind, AgentInboxState, AgentSendKitState, EmailMessageStatus, EmailMode } from '@prisma/client';
import { createHash } from 'crypto';
import { EmailService } from './email.service';
import {
  agentSendKitRefusalReason,
  agentSendKitTemplateSha256,
  buildAgentSendKitDefinition,
  type AgentSendKitMessage,
} from './agent-send-kit';

const NOW = new Date('2026-09-29T15:00:00.000Z');
const TEMPLATE = '{first_name},\n\nYour secure link: {token}';

const definition = buildAgentSendKitDefinition({
  bodyTemplate: TEMPLATE,
  optionalLines: [0],
  subjects: ['Your secure link'],
  recipients: ['alice@example.com', 'bob@example.com'],
  fromAddress: 'outreach@example.org',
  capPerDay: 2,
});

function message(overrides: Partial<AgentSendKitMessage> = {}): AgentSendKitMessage {
  return {
    fromAddress: 'outreach@example.org',
    toAddress: 'alice@example.com',
    toAddresses: ['alice@example.com'],
    ccAddresses: [],
    bccAddresses: [],
    subject: 'RE: Your secure link',
    body: 'Ana,\n\nYour secure link: 0123456789abcdef',
    attachments: [],
    ...overrides,
  };
}

function kit(
  overrides: Partial<typeof definition> & { state?: 'PROPOSED' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'RETURNED' | 'SUPERSEDED' } = {},
) {
  return {
    ...definition,
    expiresAt: new Date('2026-10-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('personalised agent send-kit guard', () => {
  type RefusalCase = {
    message?: AgentSendKitMessage;
    kit?: ReturnType<typeof kit> | null;
    sentToday?: number;
    now?: Date;
  };
  const refusalCases: Array<[string, RefusalCase]> = [
    ['kit_missing', { kit: null }],
    ['kit_expired', { kit: kit({}), now: new Date('2026-10-02T00:00:00.000Z') }],
    ['from_mismatch', { message: message({ fromAddress: 'other@example.org' }) }],
    ['extra_recipients', { message: message({ toAddresses: ['alice@example.com', 'bob@example.com'] }) }],
    ['attachments_not_allowed', { message: message({ attachments: [{ name: 'x.pdf' }] }) }],
    ['recipient_not_in_kit', { message: message({ toAddress: 'carol@example.com', toAddresses: ['carol@example.com'] }) }],
    ['subject_not_in_kit', { message: message({ subject: 'Different subject' }) }],
    ['body_mismatch', { message: message({ body: 'No longer the approved body.' }) }],
    ['cap_reached', { sentToday: 2 }],
  ];

  it.each(refusalCases)('refuses with reason %s', (reason, input) => {
    expect(
      agentSendKitRefusalReason({
        message: input.message ?? message(),
        kit: input.kit === null ? null : input.kit ?? kit(),
        sentToday: input.sentToday ?? 0,
        now: input.now ?? NOW,
      }),
    ).toBe(reason);
  });

  it('refuses proposed and rejected kits with distinct guard reasons', () => {
    expect(
      agentSendKitRefusalReason({ message: message(), kit: kit({ state: 'PROPOSED' }), sentToday: 0, now: NOW }),
    ).toBe('kit_not_approved');
    expect(
      agentSendKitRefusalReason({ message: message(), kit: kit({ state: 'REJECTED' }), sentToday: 0, now: NOW }),
    ).toBe('kit_rejected');
    expect(
      agentSendKitRefusalReason({ message: message(), kit: kit({ state: 'RETURNED' }), sentToday: 0, now: NOW }),
    ).toBe('kit_returned');
    expect(
      agentSendKitRefusalReason({ message: message(), kit: kit({ state: 'SUPERSEDED' }), sentToday: 0, now: NOW }),
    ).toBe('kit_superseded');
  });

  it('accepts a valid personalised message and a single leading RE: subject prefix', () => {
    expect(agentSendKitRefusalReason({ message: message(), kit: kit(), sentToday: 1, now: NOW })).toBeNull();
  });

  it('accepts the optional greeting line when present and absent', () => {
    expect(agentSendKitRefusalReason({ message: message(), kit: kit(), sentToday: 0, now: NOW })).toBeNull();
    expect(
      agentSendKitRefusalReason({
        message: message({ body: 'Your secure link: 0123456789abcdef' }),
        kit: kit(),
        sentToday: 0,
        now: NOW,
      }),
    ).toBeNull();
  });

  it('refuses a body with one extra character appended', () => {
    expect(
      agentSendKitRefusalReason({
        message: message({ body: 'Ana,\n\nYour secure link: 0123456789abcdef!' }),
        kit: kit(),
        sentToday: 0,
        now: NOW,
      }),
    ).toBe('body_mismatch');
  });

  it('accepts CRLF in the staged body after normalisation', () => {
    expect(
      agentSendKitRefusalReason({
        message: message({ body: 'Ana,\r\n\r\nYour secure link: 0123456789abcdef' }),
        kit: kit(),
        sentToday: 0,
        now: NOW,
      }),
    ).toBeNull();
  });

  it('refuses a token with only 15 hexadecimal characters', () => {
    expect(
      agentSendKitRefusalReason({
        message: message({ body: 'Ana,\n\nYour secure link: 0123456789abcde' }),
        kit: kit(),
        sentToday: 0,
        now: NOW,
      }),
    ).toBe('body_mismatch');
  });
});

describe('approve_send_kit and agent-inbox projections', () => {
  // The service checks expiry against the real clock while the fixtures use fixed dates around NOW.
  // Pin Date to NOW (only Date; timers and microtasks stay real) so the suite does not expire with the calendar.
  beforeEach(() => {
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'],
    });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function serviceWithTx(tx: Record<string, unknown>): EmailService {
    const prisma = {
      withWorkspace: jest.fn((_workspace: string, _uid: string, fn: (value: unknown) => unknown) => fn({ $queryRaw: jest.fn().mockResolvedValue([]), ...tx })),
    } as any;
    return new EmailService(prisma, {} as never, {} as never, {} as never);
  }

  function storedKit(overrides: Record<string, unknown> = {}) {
    return {
      kitId: 'kit-1',
      workspaceId: 'workspace-1',
      state: AgentSendKitState.PROPOSED,
      title: 'Secure links',
      proposedBy: 'agent-1',
      proposedAt: NOW,
      approvedBy: null,
      approvedAt: null,
      rejectedBy: null,
      rejectedAt: null,
      note: null,
      templateSha256: agentSendKitTemplateSha256(definition),
      bodyTemplate: definition.bodyTemplate,
      placeholderRules: definition.placeholderRules,
      optionalLines: definition.optionalLines,
      subjects: definition.subjects,
      recipients: definition.recipients,
      recipientHashes: definition.recipientHashes,
      fromAddress: definition.fromAddress,
      capPerDay: definition.capPerDay,
      expiresAt: new Date('2026-10-01T00:00:00.000Z'),
      ...overrides,
    };
  }

  function proposalInput(overrides: Record<string, unknown> = {}) {
    return {
      kitId: 'kit-1',
      title: 'Secure links',
      bodyTemplate: TEMPLATE,
      optionalLines: [0],
      subjects: ['Your secure link'],
      recipients: ['ALICE@example.com', 'bob@example.com'],
      fromAddress: 'outreach@example.org',
      capPerDay: 2,
      expiresAt: new Date('2026-10-01T00:00:00.000Z'),
      ...overrides,
    };
  }

  it('proposes idempotently and retains lower-cased recipients plus the hash', async () => {
    const existing = storedKit();
    const create = jest.fn();
    const update = jest.fn();
    const tx = {
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(existing), create, update },
      emailMessage: { count: jest.fn().mockResolvedValue(0) },
    };
    const out = await serviceWithTx(tx).proposeSendKit('workspace-1', 'agent-1', proposalInput());
    expect(out).toMatchObject({ kit_id: 'kit-1', state: 'PROPOSED', template_sha256: existing.templateSha256, replaced: false });
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('replaces a different definition while the proposal is still PROPOSED and says so', async () => {
    const existing = storedKit({ bodyTemplate: 'Old {token}', templateSha256: 'f'.repeat(64) });
    const replaced = storedKit({ title: 'New secure links' });
    const update = jest.fn().mockResolvedValue(replaced);
    const tx = {
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(existing), create: jest.fn(), update },
      emailMessage: { count: jest.fn().mockResolvedValue(0) },
    };
    const out = await serviceWithTx(tx).proposeSendKit('workspace-1', 'agent-2', proposalInput({ title: 'New secure links' }));
    expect(out.replaced).toBe(true);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { kitId: 'kit-1' }, data: expect.objectContaining({ state: AgentSendKitState.PROPOSED, proposedBy: 'agent-2' }) }));
  });

  it('refuses a different definition after approval', async () => {
    const tx = {
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(storedKit({ state: AgentSendKitState.APPROVED })), create: jest.fn(), update: jest.fn() },
      emailMessage: { count: jest.fn().mockResolvedValue(0) },
    };
    await expect(
      serviceWithTx(tx).proposeSendKit('workspace-1', 'agent-1', proposalInput({ title: 'Changed title' })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.agentSendKit.update).not.toHaveBeenCalled();
  });

  it('approves a proposed kit by hash only and refuses a hash mismatch, wrong state, and expiry', async () => {
    const update = jest.fn().mockResolvedValue(storedKit({ state: AgentSendKitState.APPROVED, approvedBy: 'human-1', approvedAt: NOW }));
    const tx = {
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(storedKit()), create: jest.fn(), update },
      emailMessage: { count: jest.fn().mockResolvedValue(0) },
    };
    const service = serviceWithTx(tx);
    await expect(service.approveSendKit('workspace-1', 'human-1', { kitId: 'kit-1', templateSha256: '0'.repeat(64) })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.approveSendKit('workspace-1', 'human-1', { kitId: 'kit-1', templateSha256: storedKit().templateSha256 })).resolves.toMatchObject({ state: 'APPROVED' });

    tx.agentSendKit.findFirst.mockResolvedValue(storedKit({ state: AgentSendKitState.APPROVED }));
    await expect(service.approveSendKit('workspace-1', 'human-1', { kitId: 'kit-1', templateSha256: storedKit().templateSha256 })).rejects.toThrow('Only a proposed');
    tx.agentSendKit.findFirst.mockResolvedValue(storedKit({ expiresAt: new Date('2026-09-01T00:00:00.000Z') }));
    await expect(service.approveSendKit('workspace-1', 'human-1', { kitId: 'kit-1', templateSha256: storedKit().templateSha256 })).rejects.toThrow('expired');
  });

  it('rejects a proposed kit with an audit note', async () => {
    const updated = storedKit({ state: AgentSendKitState.REJECTED, rejectedBy: 'human-1', rejectedAt: NOW, note: 'Copy is not ready.' });
    const tx = {
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(storedKit()), update: jest.fn().mockResolvedValue(updated) },
      emailMessage: { count: jest.fn().mockResolvedValue(0) },
    };
    await expect(serviceWithTx(tx).rejectSendKit('workspace-1', 'human-1', 'kit-1', 'Copy is not ready.')).resolves.toMatchObject({ state: 'REJECTED', note: 'Copy is not ready.' });
    expect(tx.agentSendKit.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: AgentSendKitState.REJECTED, rejectedBy: 'human-1', note: 'Copy is not ready.' }) }));
  });

  it('returns list and get shapes with recipient count and sent_today', async () => {
    const row = storedKit();
    const tx = {
      agentSendKit: { findMany: jest.fn().mockResolvedValue([row]), findFirst: jest.fn().mockResolvedValue(row) },
      emailMessage: { count: jest.fn().mockResolvedValue(1) },
    };
    const service = serviceWithTx(tx);
    await expect(service.listSendKits('workspace-1', 'human-1')).resolves.toMatchObject({
      0: expect.objectContaining({ id: 'kit-1', recipient_count: 2, sent_today: 1 }),
    });
    await expect(service.getSendKit('workspace-1', 'human-1', 'kit-1')).resolves.toMatchObject({
      kit_id: 'kit-1', recipients: ['alice@example.com', 'bob@example.com'], body_template: TEMPLATE,
    });
  });

  it('counts send-kit preview sends in the current New York calendar day', async () => {
    jest.setSystemTime(new Date('2026-10-17T00:30:00.000Z'));
    const row = storedKit({ expiresAt: new Date('2026-11-02T00:00:00.000Z') });
    const count = jest.fn().mockResolvedValue(1);
    const tx = {
      agentSendKit: { findMany: jest.fn().mockResolvedValue([row]) },
      emailMessage: { count },
    };

    await serviceWithTx(tx).listSendKits('workspace-1', 'human-1');

    expect(count).toHaveBeenCalledWith({
      where: {
        workspaceId: 'workspace-1',
        kitId: 'kit-1',
        sentAt: {
          gte: new Date('2026-10-16T04:00:00.000Z'),
          lt: new Date('2026-10-17T04:00:00.000Z'),
        },
      },
    });
  });

  it('counts send-kit approval-path sends in the current New York calendar day', async () => {
    jest.setSystemTime(new Date('2026-10-17T00:30:00.000Z'));
    const count = jest.fn().mockResolvedValue(2);
    const staged = message();
    const item = {
      id: 'inbox-1',
      workspaceId: 'workspace-1',
      messageId: 'message-1',
      kind: AgentInboxKind.EMAIL,
      state: AgentInboxState.PENDING,
      approvalTier: 'MAILBOX_OWNER',
      draftedBy: 'agent-1',
      payload: null,
      message: {
        id: 'message-1',
        mailboxAccountId: null,
        sendAt: null,
        kitId: 'kit-1',
        fromAddress: staged.fromAddress,
        toAddress: staged.toAddress,
        toAddresses: staged.toAddresses,
        ccAddresses: staged.ccAddresses,
        bccAddresses: staged.bccAddresses,
        subject: staged.subject,
        body: staged.body,
        bodyHtml: null,
        attachments: [],
      },
    };
    const tx = {
      agentInboxItem: { findFirst: jest.fn().mockResolvedValue(item) },
      mailDomain: { findMany: jest.fn().mockResolvedValue([]) },
      trustedCorrespondent: { findMany: jest.fn().mockResolvedValue([]) },
      agentSendKit: {
        findFirst: jest.fn().mockResolvedValue(
          storedKit({ state: AgentSendKitState.APPROVED, expiresAt: new Date('2026-11-02T00:00:00.000Z') }),
        ),
      },
      emailMessage: { count },
    };

    const service = serviceWithTx(tx);
    await expect(
      service.approveAgentInboxItem('workspace-1', 'agent-1', 'inbox-1', {
        note: null,
        trustRecipients: false,
        agentPrincipal: true,
      }),
    ).rejects.toThrow('daily cap');

    expect(count).toHaveBeenCalledWith({
      where: {
        workspaceId: 'workspace-1',
        kitId: 'kit-1',
        sentAt: {
          gte: new Date('2026-10-16T04:00:00.000Z'),
          lt: new Date('2026-10-17T04:00:00.000Z'),
        },
      },
    });
  });

  it('adds proposed kits to the pending inbox count', async () => {
    const tx = {
      agentInboxItem: { count: jest.fn().mockResolvedValue(3) },
      agentSendKit: { count: jest.fn().mockResolvedValue(2) },
    };
    await expect(serviceWithTx(tx).countAgentInboxPending('workspace-1', 'human-1')).resolves.toBe(5);
  });

  it('refuses a wrong template_sha256 before writing the kit', async () => {
    const create = jest.fn();
    const tx = { agentSendKit: { findFirst: jest.fn(), create, update: jest.fn() } };
    const service = serviceWithTx(tx);
    await expect(
      service.approveSendKit('workspace-1', 'human-1', {
        kitId: 'kit-1',
        bodyTemplate: TEMPLATE,
        optionalLines: [0],
        subjects: ['Your secure link'],
        recipients: ['alice@example.com', 'bob@example.com'],
        fromAddress: 'outreach@example.org',
        capPerDay: 2,
        templateSha256: '0'.repeat(64),
        expiresAt: new Date('2026-10-01T00:00:00.000Z'),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(create).not.toHaveBeenCalled();
  });

  it('stores hashed recipients and the canonical definition on human approval', async () => {
    const create = jest.fn().mockResolvedValue({ kitId: 'kit-1' });
    const tx = {
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(null), create, update: jest.fn() },
    };
    const service = serviceWithTx(tx);
    const templateSha256 = agentSendKitTemplateSha256(definition);
    await service.approveSendKit('workspace-1', 'human-1', {
      kitId: 'kit-1',
      bodyTemplate: TEMPLATE,
      optionalLines: [0],
      subjects: ['Your secure link'],
      recipients: ['alice@example.com', 'bob@example.com'],
      fromAddress: 'outreach@example.org',
      capPerDay: 2,
      templateSha256,
      expiresAt: new Date('2026-10-01T00:00:00.000Z'),
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        templateSha256,
        bodyTemplate: TEMPLATE,
        placeholderRules: definition.placeholderRules,
        optionalLines: [0],
        subjects: ['Your secure link'],
        recipientHashes: definition.recipientHashes,
        fromAddress: 'outreach@example.org',
        capPerDay: 2,
      }),
    });
  });

  describe('R6-1 legacy approve limits', () => {
    const legacy = (rules: Record<string, string> | undefined, extra: Record<string, unknown> = {}) => ({
      kitId: 'kit-1',
      bodyTemplate: 'Hi {a}',
      placeholderRules: rules,
      optionalLines: [],
      subjects: ['Hello'],
      recipients: ['alice@example.com'],
      fromAddress: 'outreach@example.org',
      capPerDay: 2,
      expiresAt: new Date('2026-10-01T00:00:00.000Z'),
      ...extra,
    });

    it('refuses a legacy create with 33 rules or a 65-char rule before any write', async () => {
      const create = jest.fn();
      const tx = { agentSendKit: { findFirst: jest.fn().mockResolvedValue(null), create, update: jest.fn() } };
      const service = serviceWithTx(tx);
      const many: Record<string, string> = { a: '[a-z]{1,5}' };
      for (let i = 0; i < 32; i++) many[`unused${i}`] = 'x';
      await expect(
        service.approveSendKit('workspace-1', 'human-1', { ...legacy(many), templateSha256: '0'.repeat(64) }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.approveSendKit('workspace-1', 'human-1', {
          ...legacy({ a: 'a'.repeat(65) }),
          templateSha256: '0'.repeat(64),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(create).not.toHaveBeenCalled();
    });

    it('still approves an unchanged stored kit whose rules exceed the new limits', async () => {
      const rules: Record<string, string> = { a: '[a-z]{1,5}' };
      for (let i = 0; i < 40; i++) rules[`unused${i}`] = 'x';
      const input = legacy(rules);
      const def = buildAgentSendKitDefinition({ ...input, allowUnusedRules: true } as any);
      const sha = agentSendKitTemplateSha256(def);
      const stored = storedKit({
        state: AgentSendKitState.PROPOSED,
        templateSha256: sha,
        bodyTemplate: def.bodyTemplate,
        placeholderRules: rules,
        subjects: def.subjects,
        recipients: def.recipients,
        recipientHashes: def.recipientHashes,
        optionalLines: def.optionalLines,
      });
      const update = jest.fn().mockResolvedValue({ ...stored, state: AgentSendKitState.APPROVED });
      const tx = { agentSendKit: { findFirst: jest.fn().mockResolvedValue(stored), create: jest.fn(), update } };
      const service = serviceWithTx(tx);
      await expect(
        service.approveSendKit('workspace-1', 'human-1', { ...input, templateSha256: sha } as any),
      ).resolves.toMatchObject({ state: 'APPROVED' });
      // A different map is not lenient: the same 40 rules with one changed is refused.
      await expect(
        service.approveSendKit('workspace-1', 'human-1', {
          ...legacy({ ...rules, unused0: 'y' }),
          templateSha256: sha,
        } as any),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  it('includes body_sha256, reply thread_id, and kit_id in list and single-item views', async () => {
    const body = 'Ana,\n\nYour secure link: 0123456789abcdef';
    const bodySha256 = createHash('sha256').update(body, 'utf8').digest('hex');
    const item = {
      id: 'item-1',
      messageId: 'message-1',
      kind: AgentInboxKind.EMAIL,
      payload: null,
      state: AgentInboxState.PENDING,
      draftedBy: 'agent-1',
      summary: 'Your secure link',
      reviewedByUcUid: null,
      reviewedAt: null,
      reviewNote: null,
      bodySha256,
      sentBodySha256: null,
      editedBeforeSend: null,
      factualCorrection: null,
      createdAt: NOW,
      message: {
        id: 'message-1',
        threadId: 'provider-thread-after-send',
        inReplyToThreadId: 'reply-thread-at-compose',
        kitId: 'kit-1',
        fromAddress: 'outreach@example.org',
        toAddress: 'alice@example.com',
        toAddresses: ['alice@example.com'],
        ccAddresses: [],
        bccAddresses: [],
        subject: 'Your secure link',
        body,
        preview: body,
        attachments: null,
        bodyHtml: null,
        status: EmailMessageStatus.PENDING_APPROVAL,
        mode: EmailMode.DRAFT,
        sentAt: null,
        createdAt: NOW,
      },
    };
    const tx = {
      agentInboxItem: {
        findMany: jest.fn().mockResolvedValue([item]),
        findFirst: jest.fn().mockResolvedValue(item),
      },
    };
    const service = serviceWithTx(tx);
    const expectedHash = createHash('sha256').update(body, 'utf8').digest('hex');
    const list = await service.listAgentInbox('workspace-1', 'human-1');
    const detail = await service.getAgentInboxItemDetail('workspace-1', 'human-1', 'item-1');

    expect(list[0]).toMatchObject({ body_sha256: expectedHash, thread_id: 'reply-thread-at-compose', kit_id: 'kit-1' });
    expect(detail).toMatchObject({
      body_sha256: expectedHash,
      thread_id: 'reply-thread-at-compose',
      kit_id: 'kit-1',
    });
  });

  it('derives EXPIRED and persists the prior state when a kit is read after expiry', async () => {
    const row = storedKit({
      expiresAt: new Date('2026-09-01T00:00:00.000Z'),
      state: AgentSendKitState.PROPOSED,
    });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const tx = {
      agentSendKit: { findMany: jest.fn().mockResolvedValue([row]), updateMany },
      emailMessage: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    };

    const [view] = await serviceWithTx(tx).listSendKits('workspace-1', 'human-1');

    expect(view).toMatchObject({ state: AgentSendKitState.EXPIRED, unsent_count: 2 });
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        kitId: 'kit-1',
        workspaceId: 'workspace-1',
        state: { in: [AgentSendKitState.PROPOSED, AgentSendKitState.APPROVED] },
      }),
      data: { state: AgentSendKitState.EXPIRED, expiredFromState: AgentSendKitState.PROPOSED },
    });
  });

  it('does not clobber a kit that raced to a non-expirable state while being read', async () => {
    const row = storedKit({
      expiresAt: new Date('2026-09-01T00:00:00.000Z'),
      state: AgentSendKitState.PROPOSED,
    });
    // The claim matches 0 rows (a racing rejection moved it); re-read returns
    // the fresh REJECTED row — the stale PROPOSED read is NOT expired over it.
    const fresh = storedKit({ state: AgentSendKitState.REJECTED, expiredFromState: null });
    const tx = {
      agentSendKit: {
        findMany: jest.fn().mockResolvedValue([row]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findFirst: jest.fn().mockResolvedValue(fresh),
      },
      emailMessage: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    };

    const [view] = await serviceWithTx(tx).listSendKits('workspace-1', 'human-1');

    expect(view).toMatchObject({ state: AgentSendKitState.REJECTED });
  });

  it('extends an expired kit only after re-attesting the same template hash', async () => {
    const row = storedKit({
      state: AgentSendKitState.EXPIRED,
      expiredFromState: AgentSendKitState.APPROVED,
      expiresAt: new Date('2026-09-01T00:00:00.000Z'),
      approvedBy: 'human-1',
      approvedAt: NOW,
    });
    const updated = {
      ...row,
      state: AgentSendKitState.APPROVED,
      expiredFromState: null,
      expiresAt: new Date('2026-10-10T00:00:00.000Z'),
    };
    const update = jest.fn().mockResolvedValue(updated);
    const audit = jest.fn().mockResolvedValue({});
    const tx = {
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(row), update },
      emailMessage: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
      agentActionEvent: { create: audit },
    };

    const out = await serviceWithTx(tx).extendSendKit('workspace-1', 'human-1', {
      kitId: 'kit-1',
      expiresAt: new Date('2026-10-10T00:00:00.000Z'),
      templateSha256: row.templateSha256,
    });

    expect(out.state).toBe(AgentSendKitState.APPROVED);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        state: AgentSendKitState.APPROVED,
        expiredFromState: null,
        expiresAt: new Date('2026-10-10T00:00:00.000Z'),
      }),
    }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kind: AgentActionKind.SEND_KIT_EXTENDED, actorUcUid: 'human-1' }),
    }));
  });

  it('re-proposes only unsent recipients and supersedes the old kit', async () => {
    const row = storedKit({
      state: AgentSendKitState.EXPIRED,
      expiredFromState: AgentSendKitState.APPROVED,
      expiresAt: new Date('2026-09-01T00:00:00.000Z'),
    });
    const created = {
      ...row,
      kitId: 'kit-2',
      state: AgentSendKitState.PROPOSED,
      recipients: ['bob@example.com'],
      recipientHashes: definition.recipientHashes.filter((hash) => hash !== definition.recipientHashes[0]),
      expiresAt: new Date('2026-10-10T00:00:00.000Z'),
      proposedAt: NOW,
    };
    const create = jest.fn().mockResolvedValue(created);
    const update = jest.fn().mockResolvedValue({ ...row, state: AgentSendKitState.SUPERSEDED, supersededByKitId: 'kit-2' });
    const audit = jest.fn().mockResolvedValue({});
    const findFirst = jest.fn().mockImplementation(({ where }) =>
      Promise.resolve(where.kitId === 'kit-1' ? row : null),
    );
    const tx = {
      agentSendKit: { findFirst, create, update },
      emailMessage: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([{ toAddress: 'alice@example.com', toAddresses: ['alice@example.com'] }]),
      },
      agentActionEvent: { create: audit },
    };

    const out = await serviceWithTx(tx).reproposeSendKit('workspace-1', 'human-1', {
      kitId: 'kit-1',
      newKitId: 'kit-2',
      expiresAt: new Date('2026-10-10T00:00:00.000Z'),
    });

    expect(out).toMatchObject({ kit_id: 'kit-2', state: AgentSendKitState.PROPOSED, unsent_count: 1 });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kitId: 'kit-2',
        state: AgentSendKitState.PROPOSED,
        recipients: ['bob@example.com'],
        capPerDay: row.capPerDay,
      }),
    });
    expect(update).toHaveBeenCalledWith({
      where: { kitId: 'kit-1' },
      data: expect.objectContaining({ state: AgentSendKitState.SUPERSEDED, supersededByKitId: 'kit-2' }),
    });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kind: AgentActionKind.SEND_KIT_REPROPOSED }),
    }));
  });

  it('returns a kit, creates a NOTICE for the drafting agent, and records the note', async () => {
    const row = storedKit({
      state: AgentSendKitState.EXPIRED,
      expiredFromState: AgentSendKitState.PROPOSED,
      expiresAt: new Date('2026-09-01T00:00:00.000Z'),
    });
    const notice = jest.fn().mockResolvedValue({ id: 'notice-1' });
    const update = jest.fn().mockResolvedValue({
      ...row,
      state: AgentSendKitState.RETURNED,
      returnNote: 'Please revise the opening line.',
      returnedBy: 'human-1',
      returnedAt: NOW,
    });
    const audit = jest.fn().mockResolvedValue({});
    const tx = {
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(row), update },
      emailMessage: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
      agentInboxItem: { create: notice },
      agentActionEvent: { create: audit },
    };

    const out = await serviceWithTx(tx).returnSendKitToAgent('workspace-1', 'human-1', {
      kitId: 'kit-1',
      note: 'Please revise the opening line.',
    });

    expect(out).toMatchObject({
      state: AgentSendKitState.RETURNED,
      return_note: 'Please revise the opening line.',
      return_notice_id: 'notice-1',
      unsent_count: 2,
    });
    expect(notice).toHaveBeenCalledWith({
      data: expect.objectContaining({
        kind: AgentInboxKind.NOTICE,
        draftedBy: 'agent-1',
        payload: {
          type: 'send_kit_returned',
          kit_id: 'kit-1',
          note: 'Please revise the opening line.',
          unsent_count: 2,
          first_recipients: ['alice@example.com', 'bob@example.com'],
        },
      }),
    });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ kind: AgentActionKind.SEND_KIT_RETURNED, agentKey: 'agent-1' }),
    }));
  });

  it('refuses approval of a draft attached to a returned kit with a clear reason', async () => {
    const staged = message();
    const item = {
      id: 'inbox-returned',
      workspaceId: 'workspace-1',
      messageId: 'message-returned',
      kind: AgentInboxKind.EMAIL,
      state: AgentInboxState.PENDING,
      approvalTier: 'MAILBOX_OWNER',
      draftedBy: 'agent-1',
      payload: null,
      message: {
        id: 'message-returned',
        mailboxAccountId: null,
        sendAt: null,
        kitId: 'kit-1',
        fromAddress: staged.fromAddress,
        toAddress: staged.toAddress,
        toAddresses: staged.toAddresses,
        ccAddresses: staged.ccAddresses,
        bccAddresses: staged.bccAddresses,
        subject: staged.subject,
        body: staged.body,
        bodyHtml: null,
        attachments: [],
      },
    };
    const tx = {
      agentInboxItem: { findFirst: jest.fn().mockResolvedValue(item) },
      mailDomain: { findMany: jest.fn().mockResolvedValue([]) },
      trustedCorrespondent: { findMany: jest.fn().mockResolvedValue([]) },
      agentSendKit: { findFirst: jest.fn().mockResolvedValue(storedKit({ state: AgentSendKitState.RETURNED })) },
      emailMessage: { count: jest.fn().mockResolvedValue(0) },
    };

    await expect(
      serviceWithTx(tx).approveAgentInboxItem('workspace-1', 'human-1', 'inbox-returned', {
        note: null,
        trustRecipients: false,
        agentPrincipal: true,
      }),
    ).rejects.toMatchObject({ response: { reason: 'kit_returned' } });
  });

  it('binds the supplied definition to the server-computed canonical hash', () => {
    expect(agentSendKitTemplateSha256(definition)).toMatch(/^[0-9a-f]{64}$/);
  });
});
