import { createHash } from 'crypto';
import {
  AgentInboxApprovalTier,
  AgentInboxKind,
  AgentInboxState,
  EmailMessageStatus,
  EmailMode,
  WorkspaceRole,
} from '@prisma/client';
import { EmailService } from '../email/email.service';
import { AgentInboxController } from './agent-inbox.controller';
import { EmailOpsTools } from '../mcp/mcp.tools';
import { MCP_MANIFEST_CATALOG } from '../mcp/mcp-manifest.catalog';

const WS = 'fictional-workspace';
const UID = 'fictional-reviewer';
const DRAFT = 'Hello Zoë,\r\nYour appointment is Tuesday.\n';
const hash = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');

function pendingItem(id = 'item-1') {
  return {
    id,
    workspaceId: WS,
    messageId: `message-${id}`,
    kind: AgentInboxKind.EMAIL,
    approvalTier: AgentInboxApprovalTier.MAILBOX_OWNER,
    approvalReason: null,
    state: AgentInboxState.PENDING as AgentInboxState,
    draftedBy: 'fictional-agent',
    summary: 'Appointment',
    payload: null as any,
    bodySha256: hash(DRAFT) as string | null,
    sentBodySha256: null as string | null,
    editedBeforeSend: null as boolean | null,
    factualCorrection: null as boolean | null,
    reviewedByUcUid: null,
    reviewedAt: null,
    reviewNote: null,
    createdAt: new Date('2026-11-01T12:00:00Z'),
    message: {
      id: `message-${id}`,
      mailboxAccountId: null,
      kitId: null,
      sendAt: null as Date | null,
      fromAddress: 'sender@example.com',
      toAddress: 'reader@example.com',
      toAddresses: ['reader@example.com'],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Appointment',
      body: DRAFT,
      bodyHtml: null,
      attachments: null,
      mode: EmailMode.DRAFT,
      status: EmailMessageStatus.PENDING_APPROVAL,
      createdAt: new Date('2026-11-01T12:00:00Z'),
    },
  };
}

function harness(rows = [pendingItem()]) {
  const tx = {
    workspace: { findUnique: jest.fn().mockResolvedValue({ agentsPaused: false }) },
    agent: { findFirst: jest.fn().mockResolvedValue(null) },
    mailboxAccount: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    agentSendKit: { findMany: jest.fn().mockResolvedValue([]) },
    emailMessage: {
      updateMany: jest.fn().mockImplementation(({ where, data }) => {
        const row = rows.find(
          (entry) => entry.message.id === where.id && entry.workspaceId === where.workspaceId,
        );
        if (!row || row.message.status !== where.status) return { count: 0 };
        Object.assign(row.message, data);
        return { count: 1 };
      }),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }) => ({ ...rows[0].message, ...data })),
      update: jest.fn().mockImplementation(({ where, data }) => {
        const message = rows.find((row) => row.message.id === where.id)!.message;
        return Object.assign(message, data);
      }),
    },
    agentInboxItem: {
      updateMany: jest.fn().mockImplementation(({ where, data }) => {
        const row = rows.find(
          (entry) => entry.id === where.id && entry.workspaceId === where.workspaceId,
        );
        if (!row || row.state !== where.state) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      create: jest.fn().mockImplementation(({ data }) => Object.assign(rows[0], data)),
      findFirst: jest
        .fn()
        .mockImplementation(({ where }) => rows.find((row) => row.id === where.id)),
      findMany: jest.fn().mockImplementation(() => rows),
      update: jest
        .fn()
        .mockImplementation(({ where, data }) =>
          Object.assign(rows.find((row) => row.id === where.id)!, data),
        ),
    },
    agentActionEvent: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    withWorkspace: jest.fn(async (_ws, _uid, fn) => fn(tx)),
  } as any;
  const service = new EmailService(prisma, {} as never, {} as never, {} as never);
  // No provider or network is used: the real approval service sees a simulated send result.
  const send = jest.spyOn(service as any, 'callEngine').mockResolvedValue({
    accepted: true,
    providerMessageId: 'fictional-provider-message',
  });
  return { rows, tx, service, send, prisma };
}

describe('agent-inbox approval evidence', () => {
  it('captures the immutable baseline when a draft is staged', async () => {
    const { service, tx, send } = harness();
    await service.composeEmail(WS, UID, {
      contactId: null,
      toAddress: 'reader@example.com',
      subject: 'Appointment',
      body: DRAFT,
      mode: 'draft',
      externalSource: 'email-ops-client',
      externalRef: 'fictional-compose',
    });
    expect(tx.agentInboxItem.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ bodySha256: hash(DRAFT) }),
      }),
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('approves a future send without entering the send lane', async () => {
    const { rows, service, tx, send } = harness();
    const sendAt = new Date(Date.now() + 15 * 60_000);

    const out = await service.approveAgentInboxItem(WS, UID, rows[0].id, {
      note: 'Schedule for review window',
      trustRecipients: false,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.MEMBER,
      factualCorrection: false,
      sendAt,
    });

    expect(send).not.toHaveBeenCalled();
    expect(rows[0].state).toBe(AgentInboxState.APPROVED);
    expect(rows[0].message.sendAt).toEqual(sendAt);
    expect((rows[0].payload as Record<string, unknown>).sends_at).toBe(sendAt.toISOString());
    expect(out?.message?.status).toBe(EmailMessageStatus.PENDING_APPROVAL.toLowerCase());
    expect(tx.agentActionEvent.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unchanged', DRAFT, false],
    ['edited', DRAFT.replace('Tuesday', 'Wednesday'), true],
    ['line endings changed', DRAFT.replace(/\r\n/g, '\n'), false],
    ['formatting whitespace changed', `  ${DRAFT.replace(/\r?\n/g, '   ')}  `, false],
    ['empty body', '', true],
  ])('approves %s text and audits both hashes', async (_label, body, edited) => {
    const { rows, service, tx, send } = harness();
    const out = await service.approveAgentInboxItem(WS, UID, rows[0].id, {
      note: 'Checked date',
      trustRecipients: false,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.MEMBER,
      factualCorrection: true,
      approvedBody: body as string,
    });
    const evidence = {
      body_sha256: hash(DRAFT),
      sent_body_sha256: hash(body as string),
      edited_before_send: edited,
      factual_correction: true,
      review_note: 'Checked date',
    };
    expect(out?.inbox).toMatchObject(evidence);
    expect(send).toHaveBeenCalledWith(null, expect.objectContaining({ body }));
    expect(JSON.parse(tx.agentActionEvent.create.mock.calls[0][0].data.detail)).toMatchObject(
      evidence,
    );
    expect(await service.listAgentInbox(WS, UID, AgentInboxState.APPROVED)).toEqual([
      expect.objectContaining(evidence),
    ]);
    expect(await service.getAgentInboxItemDetail(WS, UID, rows[0].id)).toMatchObject(evidence);
    // A retry must preserve the original decision and reviewer feedback.
    await service.approveAgentInboxItem(WS, UID, rows[0].id, {
      note: 'retry',
      trustRecipients: false,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.MEMBER,
      factualCorrection: false,
    });
    expect(rows[0].factualCorrection).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(tx.agentActionEvent.create).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy comparisons and omitted factual feedback unknown', async () => {
    const { rows, service } = harness();
    rows[0].bodySha256 = null;
    const out = await service.approveAgentInboxItem(WS, UID, rows[0].id);
    expect(out?.inbox).toMatchObject({
      sent_body_sha256: hash(DRAFT),
      edited_before_send: null,
      factual_correction: null,
    });
    expect(rows[0].bodySha256).toBeNull();
  });

  it('sends an edited body supplied by an approval front door', async () => {
    const { rows, service, send } = harness();
    const edited = 'Hello Zoë, your appointment moved to Wednesday.';
    const out = await service.approveAgentInboxItem(WS, UID, rows[0].id, {
      note: null,
      trustRecipients: false,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.MEMBER,
      factualCorrection: false,
      approvedBody: edited,
    });
    expect(send).toHaveBeenCalledWith(null, expect.objectContaining({ body: edited }));
    expect(out?.inbox).toMatchObject({
      sent_body_sha256: hash(edited),
      edited_before_send: true,
    });
  });

  it('refuses an edited body from an agent principal before phase 1', async () => {
    const { service, send, prisma } = harness();
    await expect(
      service.approveAgentInboxItem(WS, UID, 'item-1', {
        note: null,
        trustRecipients: false,
        agentPrincipal: true,
        reviewerRole: WorkspaceRole.MEMBER,
        approvedBody: 'agent-edited body',
      }),
    ).rejects.toThrow('only a human approver can edit the body');
    expect(prisma.withWorkspace).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not record successful approval evidence when sending fails', async () => {
    const { rows, service, send, tx } = harness();
    send.mockResolvedValue({ accepted: false, reason: 'Fictional send failure' });
    await expect(service.approveAgentInboxItem(WS, UID, rows[0].id)).rejects.toThrow(
      'Fictional send failure',
    );
    expect(rows[0]).toMatchObject({
      state: AgentInboxState.PENDING,
      sentBodySha256: null,
      editedBeforeSend: null,
    });
    expect(tx.agentActionEvent.create).not.toHaveBeenCalled();
  });

  it('records bulk evidence independently and preserves feedback during scheduled delivery', async () => {
    const { rows, service, tx } = harness([
      pendingItem('unchanged'),
      pendingItem('edited'),
      pendingItem('legacy'),
    ]);
    rows[1].message.body = 'Corrected appointment';
    rows[2].bodySha256 = null;
    const out = await service.bulkApproveAgentInboxItems(
      WS,
      UID,
      rows.map((row) => row.id),
      'Reviewed batch',
      false,
      false,
      WorkspaceRole.MEMBER,
      false,
    );
    // A stored body that no longer matches the staged hash is refused, not sent.
    expect(out.approved_count).toBe(2);
    expect(out.items.find((item) => item.item_id === rows[1].id)).toMatchObject({
      status: 'refused',
      reason: 'body_sha256_mismatch',
    });
    expect(rows[1].message.status).toBe(EmailMessageStatus.FAILED);
    expect(rows[1].state).toBe(AgentInboxState.PENDING);
    const scheduled = [rows[0], rows[2]];
    expect(scheduled.map((row) => row.editedBeforeSend)).toEqual([false, null]);
    for (const [index, row] of scheduled.entries()) {
      expect(row.sentBodySha256).toBe(hash(row.message.body));
      expect(row.factualCorrection).toBe(false);
      expect(JSON.parse(tx.agentActionEvent.create.mock.calls[index][0].data.detail)).toMatchObject(
        {
          body_sha256: row.bodySha256,
          sent_body_sha256: row.sentBodySha256,
          edited_before_send: row.editedBeforeSend,
          factual_correction: false,
          review_note: 'Reviewed batch',
        },
      );
    }
    await service.bulkApproveAgentInboxItems(
      WS,
      UID,
      rows.map((row) => row.id),
      'retry',
      false,
      false,
      WorkspaceRole.MEMBER,
      true,
    );
    expect(tx.agentActionEvent.create).toHaveBeenCalledTimes(2);
    rows[0].message.sendAt = new Date(Date.now() - 1000);
    await service.approveAgentInboxItem(WS, UID, rows[0].id);
    expect(rows[0]).toMatchObject({
      factualCorrection: false,
      editedBeforeSend: false,
      reviewNote: 'Reviewed batch',
    });
    expect(tx.agentActionEvent.create).toHaveBeenCalledTimes(2);
  });

  it('concurrent bulk approvals schedule and audit a pending item once', async () => {
    const { rows, service, tx } = harness();
    const read = tx.agentInboxItem.findMany.getMockImplementation()!;
    let reads = 0;
    let releaseReads!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    tx.agentInboxItem.findMany.mockImplementation(async (args) => {
      const snapshot = (await read(args)).map((row) => ({
        ...row,
        message: { ...row.message },
      }));
      if (++reads <= 2) {
        if (reads === 2) releaseReads();
        await bothRead;
      }
      return snapshot;
    });
    const results = await Promise.all([
      service.bulkApproveAgentInboxItems(WS, UID, [rows[0].id]),
      service.bulkApproveAgentInboxItems(WS, UID, [rows[0].id]),
    ]);
    expect(results.map((result) => result.items[0].status).sort()).toEqual([
      'already_approved',
      'scheduled',
    ]);
    expect(tx.agentInboxItem.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.agentActionEvent.create).toHaveBeenCalledTimes(1);
    expect(rows[0].state).toBe(AgentInboxState.APPROVED);
  });

  it('exposes null evidence for old rows without backfilling it during reads', async () => {
    const { rows, service, tx } = harness();
    rows[0].bodySha256 = null;
    rows[0].state = AgentInboxState.APPROVED;
    const [item] = await service.listAgentInbox(WS, UID, AgentInboxState.APPROVED);
    expect(item).toMatchObject({
      sent_body_sha256: null,
      edited_before_send: null,
      factual_correction: null,
    });
    expect(tx.agentInboxItem.update).not.toHaveBeenCalled();
  });
});

describe('approval feedback REST and MCP contracts', () => {
  const user = { __ucUid: UID, __humanSession: true, __entitlements: ['customer-ops', 'email-ops'] } as any;
  function fronts() {
    const { service, rows } = harness();
    const membership = {
      assertCanReviewInbox: jest.fn().mockResolvedValue(WS),
      resolveWithRole: jest.fn().mockResolvedValue({ workspaceId: WS, role: WorkspaceRole.MEMBER }),
      resolveAndAuthorize: jest.fn().mockResolvedValue(WS),
    } as any;
    const controller = new AgentInboxController(service, membership);
    const tools = new EmailOpsTools(
      membership,
      service,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, rows, controller, tools };
  }

  it.each([true, false])(
    'REST and MCP forward factual_correction=%s on single and bulk approval',
    async (value) => {
      const { service, controller, tools } = fronts();
      const single = jest
        .spyOn(service, 'approveAgentInboxItem')
        .mockResolvedValue({ inbox: {} as any, message: null });
      const bulk = jest.spyOn(service, 'bulkApproveAgentInboxItems').mockResolvedValue({} as any);
      await controller.approve(
        WS,
        user,
        'item-1',
        { note: 'Checked', factual_correction: value },
        WorkspaceRole.MEMBER,
      );
      await tools.approveAgentInboxItem(user, {
        item_id: 'item-1',
        note: 'Checked',
        factual_correction: value,
      });
      expect(single).toHaveBeenCalledTimes(2);
      expect(single).toHaveBeenNthCalledWith(1, WS, UID, 'item-1', {
        note: 'Checked',
        trustRecipients: undefined,
        agentPrincipal: false,
        reviewerRole: WorkspaceRole.MEMBER,
        factualCorrection: value,
        sendAt: undefined,
        confirmUnknownOutcome: false,
      });
      expect(single).toHaveBeenNthCalledWith(2, WS, UID, 'item-1', {
        note: 'Checked',
        trustRecipients: undefined,
        agentPrincipal: false,
        reviewerRole: WorkspaceRole.MEMBER,
        factualCorrection: value,
      });
      await controller.bulkApprove(
        WS,
        user,
        { item_ids: ['item-1'], factual_correction: value },
        WorkspaceRole.MEMBER,
      );
      await tools.bulkApproveAgentInboxItems(user, {
        item_ids: ['item-1'],
        factual_correction: value,
      });
      expect(bulk).toHaveBeenCalledTimes(2);
      expect(bulk).toHaveBeenNthCalledWith(
        1,
        WS,
        UID,
        ['item-1'],
        null,
        undefined,
        false,
        WorkspaceRole.MEMBER,
        value,
      );
      expect(bulk).toHaveBeenNthCalledWith(
        2,
        WS,
        UID,
        ['item-1'],
        null,
        undefined,
        false,
        WorkspaceRole.MEMBER,
        value,
      );
    },
  );

  it('keeps an edited body in the body slot when factual correction is omitted', async () => {
    const { service, controller, tools } = fronts();
    const single = jest
      .spyOn(service, 'approveAgentInboxItem')
      .mockResolvedValue({ inbox: {} as any, message: null });
    const edited = 'Hello Zoë, the appointment moved to Wednesday.';

    await controller.approve(WS, user, 'item-1', { body: edited }, WorkspaceRole.MEMBER);
    await tools.approveAgentInboxItem(user, { item_id: 'item-1', body: edited });

    expect(single).toHaveBeenNthCalledWith(1, WS, UID, 'item-1', {
      note: null,
      trustRecipients: undefined,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.MEMBER,
      factualCorrection: undefined,
      approvedBody: edited,
      sendAt: undefined,
      confirmUnknownOutcome: false,
    });
    expect(single).toHaveBeenNthCalledWith(2, WS, UID, 'item-1', {
      note: null,
      trustRecipients: undefined,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.MEMBER,
      approvedBody: edited,
    });
  });

  it('refuses an edited body from an MCP agent principal without calling approval service', async () => {
    const { service, tools } = fronts();
    const approve = jest.spyOn(service, 'approveAgentInboxItem');
    const agent = { ...user, __patAuth: { scopes: ['agent-inbox:approve'] } } as any;

    await expect(
      tools.approveAgentInboxItem(agent, { item_id: 'item-1', body: 'agent-edited body' }),
    ).resolves.toEqual({ ok: false, reason: 'only a human approver can edit the body' });
    expect(approve).not.toHaveBeenCalled();
  });

  it('REST detail/list and MCP list expose the same persisted evidence', async () => {
    const { service, controller, tools } = fronts();
    await service.approveAgentInboxItem(WS, UID, 'item-1', {
      note: null,
      trustRecipients: false,
      agentPrincipal: false,
      reviewerRole: WorkspaceRole.MEMBER,
      factualCorrection: false,
    });
    const evidence = {
      body_sha256: hash(DRAFT),
      sent_body_sha256: hash(DRAFT),
      edited_before_send: false,
      factual_correction: false,
    };
    expect(await controller.detail(WS, user, 'item-1')).toMatchObject({ item: evidence });
    expect(await controller.list(WS, user, { state: 'approved' })).toMatchObject({
      items: [evidence],
    });
    expect(await tools.listAgentInbox(user, { state: 'approved' })).toMatchObject({
      items: [evidence],
    });
  });

  it('advertises optional factual correction in both MCP approval schemas', () => {
    for (const name of ['approve_agent_inbox_item', 'bulk_approve_agent_inbox_items']) {
      const tool = MCP_MANIFEST_CATALOG.tools.find((entry) => entry.name === name)!;
      expect(tool.input_schema.properties).toHaveProperty('factual_correction', {
        type: 'boolean',
      });
      expect(tool.input_schema.required).not.toContain('factual_correction');
    }
    const single = MCP_MANIFEST_CATALOG.tools.find(
      (entry) => entry.name === 'approve_agent_inbox_item',
    )!;
    expect(single.input_schema.properties.body.description).toContain('human approvers only');
  });
});
