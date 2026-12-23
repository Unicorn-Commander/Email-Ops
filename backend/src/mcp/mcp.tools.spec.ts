import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AgentInboxState, MessageDisposition, WorkspaceRole } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import {
  BULK_DISPOSITION_CONCURRENCY,
  BULK_DISPOSITION_MAX_THREADS,
  EmailOpsTools,
  MCP_ATTACHMENT_MAX_BYTES,
} from './mcp.tools';
import { EmailService } from '../email/email.service';
import { AgentsService } from '../agents/agents.service';
import { EmailHealthService } from '../email-health/email-health.service';
import { ProvisioningPolicyService } from '../provisioning/provisioning-policy.service';
import { MailboxAccountsService } from '../mailbox-accounts/mailbox-accounts.service';
import { DispositionService } from '../mail-triage/disposition.service';
import { SenderPolicyService } from '../mail-triage/sender-policy.service';
import { MailEngineAdminPort } from '../mail-engine-admin/mail-engine-admin.port';
import { MailDomainService } from '../mail-engine-admin/mail-domain.service';
import {
  WorkspaceProcessingState,
  inboundWorkspaceProcessingNote,
} from '../common/workspace/feature-flags';

describe('EmailOpsTools', () => {
  let tools: EmailOpsTools;
  let membership: MembershipService;
  let mailDomains: MailDomainService;
  let admin: MailEngineAdminPort;

  beforeEach(() => {
    membership = {
      resolveWithRole: jest.fn(),
    } as any;
    mailDomains = {
      bindDomain: jest.fn(),
      assertWorkspaceOwnsDomain: jest.fn(),
      domainOf: jest.fn(),
    } as any;
    admin = {
      isConfigured: jest.fn(),
      ensureDomain: jest.fn(),
      removeDomain: jest.fn(),
      setQuota: jest.fn(),
      removeAccount: jest.fn(),
    } as any;

    tools = new EmailOpsTools(
      membership as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      admin,
      mailDomains,
    );
  });

  describe('thread source mailbox', () => {
    function threadTools(messages: unknown[] = []) {
      const email = { listThreadMessages: jest.fn().mockResolvedValue(messages) };
      const membership = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') };
      const t = new EmailOpsTools(
        membership as any,
        email as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      return { t, email, membership };
    }
    it.each(['getThread', 'listThreadMessages'] as const)(
      '%s errors for an empty implicit-default lookup',
      async (method) => {
        const { t } = threadTools();
        await expect(t[method]({} as any, { thread_id: 'external-thread' })).rejects.toThrow(
          'Pass mailbox_id from search_mail or list_threads',
        );
      },
    );
    it.each(['getThread', 'listThreadMessages'] as const)(
      '%s passes explicit source and preserves empty scoped responses',
      async (method) => {
        const { t, email } = threadTools();
        const result = await t[method]({} as any, { thread_id: 'external', mailbox_id: 'mb-1' });
        expect(result.messages).toEqual([]);
        expect(email.listThreadMessages).toHaveBeenCalledWith('ws-1', '', 'external', 'mb-1');
      },
    );
    it('keeps existing successful default-mailbox reads', async () => {
      const { t } = threadTools([{ id: 'message' }]);
      expect(await t.getThread({} as any, { thread_id: 'local' })).toEqual({
        messages: [{ id: 'message' }],
        count: 1,
      });
    });
    it('rejects workspace resolution before mail access', async () => {
      const { t, email, membership } = threadTools();
      membership.resolveAndAuthorize.mockRejectedValue(new ForbiddenException());
      await expect(
        t.getThread({} as any, { thread_id: 'external', mailbox_id: 'other' }),
      ).rejects.toThrow(ForbiddenException);
      expect(email.listThreadMessages).not.toHaveBeenCalled();
    });
  });

  describe('ensureMailDomain', () => {
    it('throws ForbiddenException for non-OWNER role', async () => {
      (membership.resolveWithRole as jest.Mock).mockResolvedValue({
        workspaceId: 'ws-1',
        role: WorkspaceRole.MEMBER,
      });

      await expect(
        tools.ensureMailDomain({} as any, { workspace_id: 'ws-1', domain: 'example.com' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('proceeds for OWNER role', async () => {
      (membership.resolveWithRole as jest.Mock).mockResolvedValue({
        workspaceId: 'ws-1',
        role: WorkspaceRole.OWNER,
      });
      (mailDomains.bindDomain as jest.Mock).mockResolvedValue({
        domain: 'example.com',
        verified: true,
      });
      (admin.isConfigured as jest.Mock).mockReturnValue(true);
      (admin.ensureDomain as jest.Mock).mockResolvedValue({ provisioned: true });

      const result = await tools.ensureMailDomain({} as any, {
        workspace_id: 'ws-1',
        domain: 'example.com',
      });
      expect(result.status).toBe('ok');
    });
  });

  describe('agent pause controls and inbox shapes', () => {
    it('returns the paused agent shape for an ADMIN and refuses a MEMBER', async () => {
      const membership = { resolveWithRole: jest.fn() } as any;
      const agents = {
        setPaused: jest.fn().mockResolvedValue({ id: 'agent-1', paused: true }),
      } as any;
      const t = new EmailOpsTools(
        membership,
        {} as any,
        agents,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      membership.resolveWithRole.mockResolvedValue({
        workspaceId: 'ws-1',
        role: WorkspaceRole.ADMIN,
      });

      await expect(
        t.pauseAgent({ __ucUid: 'uid-1' } as any, { agent_id: 'agent-1' }),
      ).resolves.toEqual({
        ok: true,
        agent: { id: 'agent-1', paused: true },
      });
      expect(agents.setPaused).toHaveBeenCalledWith('ws-1', 'uid-1', 'agent-1', true);

      membership.resolveWithRole.mockResolvedValue({
        workspaceId: 'ws-1',
        role: WorkspaceRole.MEMBER,
      });
      await expect(
        t.pauseAgent({ __ucUid: 'uid-1' } as any, { agent_id: 'agent-1' }),
      ).rejects.toThrow('Only a workspace OWNER or ADMIN');
      expect(agents.setPaused).toHaveBeenCalledTimes(1);
    });

    it('passes approval tier and matched reason through list_agent_inbox', async () => {
      const membership = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') } as any;
      const email = {
        listAgentInbox: jest.fn().mockResolvedValue([
          {
            id: 'item-1',
            approval_tier: 'owner_admin',
            approval_reason: 'currency amount: $900',
          },
        ]),
        countAgentInboxPending: jest.fn().mockResolvedValue(1),
      } as any;
      const t = new EmailOpsTools(
        membership,
        email,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      await expect(t.listAgentInbox({ __ucUid: 'uid-1' } as any, {})).resolves.toEqual({
        items: [
          { id: 'item-1', approval_tier: 'owner_admin', approval_reason: 'currency amount: $900' },
        ],
        count: 1,
      });
    });
  });

  describe('agent inbox filters', () => {
    const items = [{ id: 'item-1', external_source: 'legal-ops', external_ref: 'invitation-1' }];
    let email: { listAgentInbox: jest.Mock; countAgentInboxPending: jest.Mock };
    let membership: { resolveAndAuthorize: jest.Mock };
    let t: EmailOpsTools;

    beforeEach(() => {
      membership = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') };
      email = {
        listAgentInbox: jest.fn().mockResolvedValue(items),
        countAgentInboxPending: jest.fn().mockResolvedValue(250),
      };
      t = new EmailOpsTools(
        membership as any,
        email as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
    });

    it.each([
      { message_ids: ['message-1'] },
      { external_source: 'legal-ops' },
      { message_ids: ['message-1'], external_source: 'legal-ops', state: 'approved' as const },
      { message_ids: ['message-1'], state: 'pending' as const },
    ])('forwards filters and returns only the matching count: %j', async (filters) => {
      expect(
        await t.listAgentInbox({ __ucUid: 'uid-1' } as any, {
          workspace_id: 'requested-ws',
          ...filters,
        }),
      ).toEqual({ items, count: 1 });
      expect(membership.resolveAndAuthorize).toHaveBeenCalled();
      expect(email.listAgentInbox).toHaveBeenCalledWith(
        'ws-1',
        'uid-1',
        filters.state === 'approved'
          ? AgentInboxState.APPROVED
          : filters.state === 'pending'
            ? AgentInboxState.PENDING
            : undefined,
        { messageIds: filters.message_ids, externalSource: filters.external_source },
      );
      expect(email.countAgentInboxPending).not.toHaveBeenCalled();
    });

    it('preserves the entire unfiltered response including the pending count', async () => {
      expect(await t.listAgentInbox({ __ucUid: 'uid-1' } as any, {})).toEqual({
        items,
        count: 250,
      });
      expect(email.countAgentInboxPending).toHaveBeenCalledWith('ws-1', 'uid-1');
    });

    it('keeps an empty message selection empty, including its count', async () => {
      email.listAgentInbox.mockResolvedValue([]);
      expect(await t.listAgentInbox({ __ucUid: 'uid-1' } as any, { message_ids: [] })).toEqual({
        items: [],
        count: 0,
      });
      expect(email.countAgentInboxPending).not.toHaveBeenCalled();
    });

    it('resolves workspace authorization before accessing a filtered inbox', async () => {
      membership.resolveAndAuthorize.mockRejectedValue(new ForbiddenException());
      await expect(
        t.listAgentInbox({ __ucUid: 'uid-1' } as any, { message_ids: ['foreign-message'] }),
      ).rejects.toThrow(ForbiddenException);
      expect(email.listAgentInbox).not.toHaveBeenCalled();
    });
  });

  describe('setMailboxQuota', () => {
    it('throws ForbiddenException for non-OWNER role', async () => {
      (membership.resolveWithRole as jest.Mock).mockResolvedValue({
        workspaceId: 'ws-1',
        role: WorkspaceRole.MEMBER,
      });

      await expect(
        tools.setMailboxQuota({} as any, { workspace_id: 'ws-1', address: 'user@example.com' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('proceeds for OWNER role', async () => {
      (membership.resolveWithRole as jest.Mock).mockResolvedValue({
        workspaceId: 'ws-1',
        role: WorkspaceRole.OWNER,
      });
      (mailDomains.domainOf as jest.Mock).mockReturnValue('example.com');
      (mailDomains.assertWorkspaceOwnsDomain as jest.Mock).mockResolvedValue(undefined);
      (admin.isConfigured as jest.Mock).mockReturnValue(true);
      (admin.setQuota as jest.Mock).mockResolvedValue({ provisioned: true });

      const result = await tools.setMailboxQuota({} as any, {
        workspace_id: 'ws-1',
        address: 'user@example.com',
      });
      expect(result.status).toBe('ok');
    });
  });

  describe('searchMail — honest capability signal on connected accounts', () => {
    function toolsWith(email: Partial<EmailService>): EmailOpsTools {
      const m = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') } as any;
      return new EmailOpsTools(
        m,
        email as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
    }

    it('single mailbox: surfaces search_supported=false so empty threads is not read as "no matches"', async () => {
      const email: Partial<EmailService> = {
        listMailboxInboxPage: jest.fn().mockResolvedValue({
          threads: [],
          nextPageToken: null,
          hasMore: false,
          pagingMode: 'page_token',
          searchSupported: false, // e.g. a Microsoft account handed an operator query it can't express
          reason: null,
        }),
      };
      const t = toolsWith(email);
      const res = await t.searchMail({} as any, {
        workspace_id: 'ws-1',
        mailbox_id: 'mb-ms',
        q: 'is:flagged',
      });
      expect(res.search_supported).toBe(false);
      expect(res.threads).toEqual([]);
      expect(res.count).toBe(0);
      // it must NOT silently fall back to the unfiltered aggregate path
      expect(email.listMailboxInboxPage).toHaveBeenCalledTimes(1);
    });

    it('single mailbox: search_supported=true when the provider honoured the filter', async () => {
      const email: Partial<EmailService> = {
        listMailboxInboxPage: jest.fn().mockResolvedValue({
          threads: [{ id: 't1' }],
          nextPageToken: 'nx',
          hasMore: true,
          pagingMode: 'page_token',
          searchSupported: true,
          reason: null,
        }),
      };
      const t = toolsWith(email);
      const res = await t.searchMail({} as any, {
        workspace_id: 'ws-1',
        mailbox_id: 'mb-g',
        q: 'invoice',
      });
      expect(res.search_supported).toBe(true);
      expect(res.has_more).toBe(true);
      expect(res.next_page_token).toBe('nx');
      expect(res.count).toBe(1);
    });

    it('unified: aggregate search_supported=false when any mailbox could not filter', async () => {
      const email: Partial<EmailService> = {
        listAggregateInboxPage: jest.fn().mockResolvedValue({
          threads: [{ id: 't1' }],
          searchSupported: false,
          hasMore: false,
        }),
      };
      const t = toolsWith(email);
      const res = await t.searchMail({} as any, { workspace_id: 'ws-1', q: 'from:a@b.com' });
      expect(res.search_supported).toBe(false);
      expect(res.next_page_token).toBeNull();
      expect(email.listAggregateInboxPage).toHaveBeenCalledTimes(1);
    });
  });

  describe('mailbox_address resolution', () => {
    function toolsWith(email: Partial<EmailService>): EmailOpsTools {
      const m = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') } as any;
      return new EmailOpsTools(
        m,
        email as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
    }

    it('resolves an address before listing one mailbox', async () => {
      const email: Partial<EmailService> = {
        resolveMailboxIdForCaller: jest.fn().mockResolvedValue('mailbox-1'),
        listMailboxInbox: jest.fn().mockResolvedValue([{ id: 'thread-1' }]),
      };
      const result = await toolsWith(email).listThreads({} as any, {
        workspace_id: 'ws-1',
        mailbox_address: 'desk@example.test',
      });

      expect(result).toMatchObject({ threads: [{ id: 'thread-1' }], count: 1, folder: 'inbox' });
      expect(email.resolveMailboxIdForCaller).toHaveBeenCalledWith(
        'ws-1',
        '',
        undefined,
        'desk@example.test',
      );
      expect(email.listMailboxInbox).toHaveBeenCalledWith(
        'ws-1',
        '',
        'mailbox-1',
        undefined,
        'inbox',
        null,
        undefined,
      );
    });

    it('resolves an address before searching one mailbox', async () => {
      const email: Partial<EmailService> = {
        resolveMailboxIdForCaller: jest.fn().mockResolvedValue('mailbox-1'),
        listMailboxInboxPage: jest.fn().mockResolvedValue({
          threads: [{ id: 'thread-1' }],
          nextPageToken: null,
          hasMore: false,
          searchSupported: true,
        }),
      };
      const result = await toolsWith(email).searchMail({} as any, {
        workspace_id: 'ws-1',
        mailbox_address: 'desk@example.test',
        q: 'invoice',
      });

      expect(result.threads).toEqual([{ id: 'thread-1' }]);
      expect(email.resolveMailboxIdForCaller).toHaveBeenCalledWith(
        'ws-1',
        '',
        undefined,
        'desk@example.test',
      );
      expect(email.listMailboxInboxPage).toHaveBeenCalledWith(
        'ws-1',
        '',
        'mailbox-1',
        undefined,
        'inbox',
        'invoice',
        undefined,
      );
    });

    it('surfaces mailbox_not_found from the scoped resolver', async () => {
      const email: Partial<EmailService> = {
        resolveMailboxIdForCaller: jest
          .fn()
          .mockRejectedValue(new NotFoundException('mailbox_not_found')),
      };

      await expect(
        toolsWith(email).listThreads({} as any, {
          workspace_id: 'ws-1',
          mailbox_address: 'missing@example.test',
        }),
      ).rejects.toThrow('mailbox_not_found');
    });
  });

  describe('set_disposition / bulk_disposition — real moves, honest failures', () => {
    function toolsWith(email: Partial<EmailService>): EmailOpsTools {
      const m = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') } as any;
      return new EmailOpsTools(
        m,
        email as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        // DispositionService slot stays empty ON PURPOSE: any call into the
        // overlay-only path would throw — the tools must go through EmailService.
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
    }

    const view = (
      threadId: string,
      over: Partial<{ moved: boolean; viewEffective: boolean }> = {},
    ) => ({
      thread_id: threadId,
      disposition: MessageDisposition.TRASH,
      set_by_uc_uid: '',
      set_by_agent_key: null,
      updated_at: new Date().toISOString(),
      moved: true,
      viewEffective: false,
      ...over,
    });

    it('set_disposition delegates to applyThreadDisposition; a real move → status ok', async () => {
      const email: Partial<EmailService> = {
        applyThreadDisposition: jest.fn().mockResolvedValue(view('t1', { moved: true })),
      };
      const t = toolsWith(email);
      const res = await t.setDisposition({} as any, {
        workspace_id: 'ws-1',
        thread_id: 't1',
        disposition: 'TRASH',
      });
      expect(res.status).toBe('ok');
      expect(email.applyThreadDisposition).toHaveBeenCalledWith(
        'ws-1',
        '',
        't1',
        MessageDisposition.TRASH,
        { agentKey: null },
      );
    });

    it('set_disposition: external thread that could not be moved → status failed + reason (never a fake ok)', async () => {
      const email: Partial<EmailService> = {
        applyThreadDisposition: jest
          .fn()
          .mockResolvedValue(view('t-ext', { moved: false, viewEffective: false })),
      };
      const t = toolsWith(email);
      const res = await t.setDisposition({} as any, {
        workspace_id: 'ws-1',
        thread_id: 't-ext',
        disposition: 'TRASH',
      });
      expect(res.status).toBe('failed');
      expect(res.reason).toBe('provider_move_failed');
    });

    it('set_disposition: sovereign engine-dormant (moved:false but viewEffective:true) → ok (degrade-clean)', async () => {
      const email: Partial<EmailService> = {
        applyThreadDisposition: jest
          .fn()
          .mockResolvedValue(view('t-sov', { moved: false, viewEffective: true })),
      };
      const t = toolsWith(email);
      const res = await t.setDisposition({} as any, {
        workspace_id: 'ws-1',
        thread_id: 't-sov',
        disposition: 'ARCHIVE',
      });
      expect(res.status).toBe('ok');
    });

    it('bulk_disposition: mixed batch — moved → succeeded; external-unmoved + rejection → failed (isolation)', async () => {
      const email: Partial<EmailService> = {
        applyThreadDisposition: jest.fn().mockImplementation(async (_ws, _uid, threadId) => {
          if (threadId === 'a') return view('a', { moved: true });
          if (threadId === 'b') return view('b', { moved: false, viewEffective: false });
          throw new Error('provider 500'); // c — must not fail the batch
        }),
      };
      const t = toolsWith(email);
      const res = await t.bulkDisposition({} as any, {
        workspace_id: 'ws-1',
        thread_ids: ['a', 'b', 'c'],
        disposition: 'TRASH',
      });
      expect(res.succeeded).toEqual(['a']);
      expect(res.failed).toEqual(['b', 'c']);
      expect(email.applyThreadDisposition).toHaveBeenCalledTimes(3);
    });

    it('bulk_disposition: sovereign engine-dormant threads (viewEffective:true) count as succeeded', async () => {
      const email: Partial<EmailService> = {
        applyThreadDisposition: jest
          .fn()
          .mockResolvedValue(view('s1', { moved: false, viewEffective: true })),
      };
      const t = toolsWith(email);
      const res = await t.bulkDisposition({} as any, {
        workspace_id: 'ws-1',
        thread_ids: ['s1', 's2'],
        disposition: 'ARCHIVE',
      });
      expect(res.succeeded).toEqual(['s1', 's2']);
      expect(res.failed).toEqual([]);
    });

    it('bulk_disposition caps the provider fan-out (≤ BULK_DISPOSITION_CONCURRENCY in flight)', async () => {
      let inFlight = 0;
      let peak = 0;
      const email: Partial<EmailService> = {
        applyThreadDisposition: jest.fn().mockImplementation(async (_ws, _uid, threadId) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight -= 1;
          return view(threadId, { moved: true });
        }),
      };
      const t = toolsWith(email);
      const ids = Array.from({ length: 20 }, (_, i) => `t${i}`);
      const res = await t.bulkDisposition({} as any, {
        workspace_id: 'ws-1',
        thread_ids: ids,
        disposition: 'TRASH',
      });
      expect(res.succeeded).toEqual(ids);
      expect(peak).toBeLessThanOrEqual(BULK_DISPOSITION_CONCURRENCY);
    });

    it('EO-COST-2b: refuses a bulk_disposition batch over 200 thread_ids (manifest cap is advisory)', async () => {
      const email: Partial<EmailService> = {
        applyThreadDisposition: jest.fn(),
      };
      const t = toolsWith(email);
      const ids = Array.from({ length: BULK_DISPOSITION_MAX_THREADS + 1 }, (_, i) => `t${i}`);
      await expect(
        t.bulkDisposition({} as any, {
          workspace_id: 'ws-1',
          thread_ids: ids,
          disposition: 'TRASH',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(email.applyThreadDisposition).not.toHaveBeenCalled();
    });

    it('EO-COST-2b: accepts a batch of exactly 200 thread_ids', async () => {
      const email: Partial<EmailService> = {
        applyThreadDisposition: jest
          .fn()
          .mockImplementation(async (_w, _u, id) => view(id, { moved: true })),
      };
      const t = toolsWith(email);
      const ids = Array.from({ length: BULK_DISPOSITION_MAX_THREADS }, (_, i) => `t${i}`);
      const res = await t.bulkDisposition({} as any, {
        workspace_id: 'ws-1',
        thread_ids: ids,
        disposition: 'TRASH',
      });
      expect(res.failed).toEqual([]);
      expect(res.succeeded).toHaveLength(BULK_DISPOSITION_MAX_THREADS);
    });
  });

  describe('set_sender_policy — the state read happens BEFORE the write', () => {
    function toolsWith(senderPolicy: Partial<SenderPolicyService>): EmailOpsTools {
      const m = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') } as any;
      return new EmailOpsTools(
        m,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        senderPolicy as any,
        {} as any,
        {} as any,
      );
    }

    it('a failed state read writes NO rule (the write never runs)', async () => {
      const senderPolicy: Partial<SenderPolicyService> = {
        blockingProcessing: jest.fn().mockRejectedValue(new Error('db down')),
        set: jest.fn().mockResolvedValue({ scope: 'ADDRESS', pattern: 'spam@example.com' }),
      };
      const t = toolsWith(senderPolicy);
      await expect(
        t.setSenderPolicy({} as any, {
          workspace_id: 'ws-1',
          pattern: 'spam@example.com',
          kind: 'BLOCK',
        }),
      ).rejects.toThrow('db down');
      expect(senderPolicy.set).not.toHaveBeenCalled();
    });

    it('the happy path writes once; the answer carries processing + processing_note', async () => {
      const rule = { scope: 'ADDRESS', pattern: 'spam@example.com', kind: 'BLOCK' };
      const senderPolicy: Partial<SenderPolicyService> = {
        blockingProcessing: jest.fn().mockResolvedValue('partial' as WorkspaceProcessingState),
        set: jest.fn().mockResolvedValue(rule),
      };
      const t = toolsWith(senderPolicy);
      const res = await t.setSenderPolicy({} as any, {
        workspace_id: 'ws-1',
        pattern: 'spam@example.com',
        kind: 'BLOCK',
      });
      expect(senderPolicy.set).toHaveBeenCalledTimes(1);
      expect(res.status).toBe('ok');
      expect(res.sender_policy).toBe(rule);
      expect(res.processing).toBe('partial');
      expect(res.processing_note).toBe(inboundWorkspaceProcessingNote('partial'));
    });

    it('BLOCK and ALLOW answer the same note for off and partial, naming no kind and no workspace', async () => {
      const noteFor = async (kind: 'BLOCK' | 'ALLOW', state: 'off' | 'partial') => {
        const senderPolicy: Partial<SenderPolicyService> = {
          blockingProcessing: jest.fn().mockResolvedValue(state as WorkspaceProcessingState),
          set: jest.fn().mockResolvedValue({ scope: 'ADDRESS', pattern: 'x@example.com', kind }),
        };
        const t = toolsWith(senderPolicy);
        const res = await t.setSenderPolicy({} as any, {
          workspace_id: 'ws-1',
          pattern: 'x@example.com',
          kind,
        });
        expect(res.status).toBe('ok');
        expect(res.processing).toBe(state);
        return res.processing_note;
      };
      for (const state of ['off', 'partial'] as const) {
        const blockNote = await noteFor('BLOCK', state);
        const allowNote = await noteFor('ALLOW', state);
        expect(blockNote).toBe(allowNote);
        expect(blockNote).toBe(inboundWorkspaceProcessingNote(state));
        const lower = blockNote.toLowerCase();
        for (const word of ['block', 'blocked', 'blocking', 'trust', 'trusted']) {
          expect(lower).not.toContain(word);
        }
        expect(blockNote).not.toContain('in this workspace');
      }
    });
  });

  describe('EO-COST-2a: sweep_hard_bounces since_days cap via the MCP tool path', () => {
    function toolsWith(suppressions: any): EmailOpsTools {
      const m = {
        assertCanReviewInbox: jest.fn().mockResolvedValue('ws-1'),
      } as any;
      return new EmailOpsTools(
        m,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        suppressions,
      );
    }

    it('forwards a since_days over 90 to the service, which refuses it', async () => {
      const suppressions = {
        sweepHardBounces: jest
          .fn()
          .mockRejectedValue(new BadRequestException('sinceDays must be at most 90.')),
      };
      const t = toolsWith(suppressions);
      await expect(
        t.sweepHardBounces({} as any, { workspace_id: 'ws-1', since_days: 91 }),
      ).rejects.toThrow('sinceDays must be at most 90.');
      expect(suppressions.sweepHardBounces).toHaveBeenCalledWith('ws-1', {
        mailboxId: undefined,
        sinceDays: 91,
        dryRun: undefined,
      });
    });

    it('forwards a since_days at exactly 90 to the service, which accepts it', async () => {
      const suppressions = {
        sweepHardBounces: jest.fn().mockResolvedValue({
          scanned: 0,
          hard_bounces: 0,
          added: 0,
          already_present: 0,
          skipped_soft: 0,
        }),
      };
      const t = toolsWith(suppressions);
      const res = await t.sweepHardBounces({} as any, { workspace_id: 'ws-1', since_days: 90 });
      expect(res.scanned).toBe(0);
      expect(suppressions.sweepHardBounces).toHaveBeenCalledWith('ws-1', {
        mailboxId: undefined,
        sinceDays: 90,
        dryRun: undefined,
      });
    });
  });

  describe('getAttachment — bytes by blob_id', () => {
    function toolsWith(email: Partial<EmailService>): EmailOpsTools {
      const m = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') } as any;
      return new EmailOpsTools(
        m,
        email as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
    }

    it('returns base64 bytes + provider-carried name/mime (Graph lane)', async () => {
      const email: Partial<EmailService> = {
        downloadAttachment: jest.fn().mockResolvedValue({
          data: Buffer.from('PK\x03\x04zip'),
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          filename: 'report.docx',
        }),
      };
      const t = toolsWith(email);
      const res: any = await t.getAttachment({} as any, {
        workspace_id: 'ws-1',
        mailbox_id: 'mb-1',
        blob_id: 'msg-1::att-1',
      });
      expect(res.name).toBe('report.docx');
      expect(res.mime_type).toContain('wordprocessingml');
      expect(res.size).toBe(Buffer.from('PK\x03\x04zip').length);
      expect(Buffer.from(res.content_base64, 'base64').toString()).toBe('PK\x03\x04zip');
      expect(email.downloadAttachment).toHaveBeenCalledWith(
        'ws-1',
        '',
        'mb-1',
        'msg-1::att-1',
        MCP_ATTACHMENT_MAX_BYTES,
      );
    });

    it('backfills name/mime from thread metadata when the byte-fetch lacks them (Gmail lane)', async () => {
      const email: Partial<EmailService> = {
        downloadAttachment: jest.fn().mockResolvedValue({
          data: Buffer.from('bytes'),
          contentType: null,
          filename: null,
        }),
        listThreadMessages: jest.fn().mockResolvedValue([
          {
            id: 'm1',
            attachments: [
              {
                blob_id: 'msg-1::att-1',
                name: 'invoice.pdf',
                type: 'application/pdf',
                size: 5,
                cid: null,
              },
            ],
          },
        ]),
      };
      const t = toolsWith(email);
      const res: any = await t.getAttachment({} as any, {
        workspace_id: 'ws-1',
        mailbox_id: 'mb-1',
        blob_id: 'msg-1::att-1',
        thread_id: 'thread-1',
      });
      expect(res.name).toBe('invoice.pdf');
      expect(res.mime_type).toBe('application/pdf');
      expect(email.listThreadMessages).toHaveBeenCalledWith('ws-1', '', 'thread-1', 'mb-1');
    });

    it('backfills James numbered MIME part metadata when the byte-fetch reports octet-stream', async () => {
      const email: Partial<EmailService> = {
        downloadAttachment: jest.fn().mockResolvedValue({
          data: Buffer.from('status bytes'),
          contentType: 'application/octet-stream',
          filename: null,
        }),
        listThreadMessages: jest.fn().mockResolvedValue([
          {
            id: 'james-message-555',
            attachments: [
              {
                blob_id: 'james-message-555_3',
                name: 'status.dat',
                type: 'message/delivery-status',
                size: 12,
                cid: null,
              },
            ],
          },
        ]),
      };
      const t = toolsWith(email);
      const res: any = await t.getAttachment({} as any, {
        workspace_id: 'ws-1',
        mailbox_id: 'mb-1',
        blob_id: 'james-message-555_3',
        thread_id: 'thread-555',
      });
      expect(res.name).toBe('status.dat');
      expect(res.mime_type).toBe('message/delivery-status');
    });

    it('backfills by unique size within the message when Gmail rotated the attachment id', async () => {
      // Gmail attachment ids are NOT stable across fetches: the fresh thread
      // read returns a DIFFERENT composite blob_id, so exact-id match fails.
      const email: Partial<EmailService> = {
        downloadAttachment: jest.fn().mockResolvedValue({
          data: Buffer.from('x'.repeat(13671)),
          contentType: null,
          filename: null,
        }),
        listThreadMessages: jest.fn().mockResolvedValue([
          {
            id: 'msg-1',
            attachments: [
              {
                blob_id: 'msg-1::ROTATED-A',
                name: 'analysis.docx',
                type: 'application/msword-x',
                size: 13671,
                cid: null,
              },
              {
                blob_id: 'msg-1::ROTATED-B',
                name: 'other.docx',
                type: 'application/msword-x',
                size: 19256,
                cid: null,
              },
            ],
          },
        ]),
      };
      const t = toolsWith(email);
      const res: any = await t.getAttachment({} as any, {
        workspace_id: 'ws-1',
        mailbox_id: 'mb-1',
        blob_id: 'msg-1::ORIGINAL-ID',
        thread_id: 'thread-1',
      });
      expect(res.name).toBe('analysis.docx');
      expect(res.mime_type).toBe('application/msword-x');
    });

    it('over the size cap: returns { error, size, max_bytes } and NO bytes (never truncates)', async () => {
      const big = Buffer.alloc(MCP_ATTACHMENT_MAX_BYTES + 1);
      const email: Partial<EmailService> = {
        downloadAttachment: jest
          .fn()
          .mockResolvedValue({ data: big, contentType: 'video/mp4', filename: 'big.mp4' }),
      };
      const t = toolsWith(email);
      const res: any = await t.getAttachment({} as any, {
        workspace_id: 'ws-1',
        mailbox_id: 'mb-1',
        blob_id: 'msg-1::att-2',
      });
      expect(res.content_base64).toBeUndefined();
      expect(res.size).toBe(MCP_ATTACHMENT_MAX_BYTES + 1);
      expect(res.max_bytes).toBe(MCP_ATTACHMENT_MAX_BYTES);
      expect(String(res.error)).toContain(String(MCP_ATTACHMENT_MAX_BYTES + 1));
    });

    it('EO-UP-1: passes the cap down and returns the cap error when the engine refuses before buffering', async () => {
      // The engine refuses on size metadata (tooBig) with empty bytes — the tool
      // must surface the cap error and never emit content_base64.
      const email: Partial<EmailService> = {
        downloadAttachment: jest.fn().mockResolvedValue({
          data: Buffer.alloc(0),
          contentType: null,
          filename: null,
          tooBig: true,
          size: 16 * 1024 * 1024,
        }),
      };
      const t = toolsWith(email);
      const res: any = await t.getAttachment({} as any, {
        workspace_id: 'ws-1',
        mailbox_id: 'mb-1',
        blob_id: 'blob-16m',
      });
      expect(email.downloadAttachment).toHaveBeenCalledWith(
        'ws-1',
        '',
        'mb-1',
        'blob-16m',
        MCP_ATTACHMENT_MAX_BYTES,
      );
      expect(res.content_base64).toBeUndefined();
      expect(res.size).toBe(16 * 1024 * 1024);
      expect(res.max_bytes).toBe(MCP_ATTACHMENT_MAX_BYTES);
      expect(String(res.error)).toContain(String(16 * 1024 * 1024));
    });

    it('unknown blob / unreachable mailbox → NotFoundException (the service degrades to null)', async () => {
      const email: Partial<EmailService> = {
        downloadAttachment: jest.fn().mockResolvedValue(null),
      };
      const t = toolsWith(email);
      await expect(
        t.getAttachment({} as any, { workspace_id: 'ws-1', mailbox_id: 'mb-x', blob_id: 'nope' }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('composeEmail — recipient mapping', () => {
    const origMode = process.env.UC_ENTITLEMENT_MODE;
    beforeEach(() => {
      process.env.UC_ENTITLEMENT_MODE = 'open';
    });
    afterEach(() => {
      if (origMode === undefined) delete process.env.UC_ENTITLEMENT_MODE;
      else process.env.UC_ENTITLEMENT_MODE = origMode;
    });

    function toolsWith(email: Partial<EmailService>): EmailOpsTools {
      const m = { resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1') } as any;
      return new EmailOpsTools(
        m,
        email as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
    }

    const user = { __entitlements: ['email-ops'] } as any;
    const base = {
      workspace_id: 'ws-1',
      subject: 'Hi',
      body: 'Body',
      mode: 'draft' as const,
      external_source: 'email-ops-mcp',
      external_ref: 'ref-1',
    };

    it('forwards to_addresses + cc + bcc + reply_all + in_reply_to_thread_id', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', mode: 'draft' });
      const t = toolsWith({ composeEmail } as any);
      await t.composeEmail(user, {
        ...base,
        to_address: 'a@acme.test',
        to_addresses: ['a@acme.test', 'b@acme.test'],
        cc: ['c@acme.test'],
        bcc: ['d@acme.test'],
        reply_all: true,
        in_reply_to_thread_id: 'thread-ms-1',
        from_address: 'aaron@magicunicorn.tech',
      });
      expect(composeEmail).toHaveBeenCalledWith(
        'ws-1',
        expect.anything(),
        expect.objectContaining({
          toAddress: 'a@acme.test',
          toAddresses: ['a@acme.test', 'b@acme.test'],
          cc: ['c@acme.test'],
          bcc: ['d@acme.test'],
          replyAll: true,
          inReplyToThreadId: 'thread-ms-1',
          fromAddress: 'aaron@magicunicorn.tech',
          mode: 'draft',
        }),
      );
    });

    it('uses the first to_addresses entry as toAddress when to_address is omitted', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1' });
      const t = toolsWith({ composeEmail } as any);
      await t.composeEmail(user, {
        ...base,
        to_addresses: ['a@acme.test', 'b@acme.test'],
      });
      expect(composeEmail).toHaveBeenCalledWith(
        'ws-1',
        expect.anything(),
        expect.objectContaining({
          toAddress: 'a@acme.test',
          toAddresses: ['a@acme.test', 'b@acme.test'],
          replyAll: false,
        }),
      );
    });

    it('stamps the staging credential identity on a draft (PAT token id, client id), never for a person', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', mode: 'draft' });
      const t = toolsWith({ composeEmail } as any);
      await t.composeEmail(
        {
          ...user,
          __patAuth: { id: 'pat-row-7', scopes: ['mail:write'], expiresAt: null, revokedAt: null },
        },
        { ...base, to_address: 'signer@example.com' },
      );
      expect(composeEmail).toHaveBeenLastCalledWith(
        'ws-1',
        expect.anything(),
        expect.objectContaining({ stagedByCredential: 'pat:pat-row-7' }),
      );
      await t.composeEmail(
        { ...user, __clientId: 'legal-ops-service' },
        { ...base, to_address: 'signer@example.com' },
      );
      expect(composeEmail).toHaveBeenLastCalledWith(
        'ws-1',
        expect.anything(),
        expect.objectContaining({ stagedByCredential: 'client:legal-ops-service' }),
      );
      await t.composeEmail(user, { ...base, to_address: 'signer@example.com' });
      expect(composeEmail).toHaveBeenLastCalledWith(
        'ws-1',
        expect.anything(),
        expect.objectContaining({ stagedByCredential: null }),
      );
    });

    it('forwards direct attachments, deferred send_at, and kit_id', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1' });
      const t = toolsWith({ composeEmail } as any);
      const sendAt = new Date(Date.now() + 10 * 60_000).toISOString();
      await t.composeEmail(user, {
        ...base,
        to_address: 'a@acme.test',
        send_at: sendAt,
        kit_id: 'kit-1',
        attachments: [
          { filename: 'brief.txt', content_type: 'text/plain', content_base64: 'SGk=' },
        ],
      });
      expect(composeEmail).toHaveBeenCalledWith(
        'ws-1',
        expect.anything(),
        expect.objectContaining({
          sendAt: new Date(sendAt),
          kitId: 'kit-1',
          attachments: [expect.objectContaining({ filename: 'brief.txt', content_base64: 'SGk=' })],
        }),
      );
    });

    it('forwards approval_note to the service (null when absent)', async () => {
      const composeEmail = jest.fn().mockResolvedValue({ id: 'm1', mode: 'draft' });
      const t = toolsWith({ composeEmail } as any);
      await t.composeEmail(user, {
        ...base,
        to_address: 'a@acme.test',
        approval_note: 'Reviewer: the balance figures come from the November statement.',
      });
      expect(composeEmail).toHaveBeenCalledWith(
        'ws-1',
        expect.anything(),
        expect.objectContaining({
          approvalNote: 'Reviewer: the balance figures come from the November statement.',
        }),
      );
      await t.composeEmail(user, { ...base, to_address: 'a@acme.test' });
      expect(composeEmail).toHaveBeenLastCalledWith(
        'ws-1',
        expect.anything(),
        expect.objectContaining({ approvalNote: null }),
      );
    });
  });

  describe('application draft tools (withdraw + read by reference)', () => {
    const draft = {
      item_id: 'item-1',
      message_id: 'message-1',
      external_source: 'legal-ops',
      external_ref: 'invitation-1',
      state: 'withdrawn',
      message_status: 'withdrawn',
    };
    let email: { withdrawAgentInboxDraft: jest.Mock; getAgentInboxDraft: jest.Mock };
    let membership: { resolveAndAuthorize: jest.Mock; assertCanReviewInbox: jest.Mock };
    let t: EmailOpsTools;

    beforeEach(() => {
      membership = {
        resolveAndAuthorize: jest.fn().mockResolvedValue('ws-1'),
        assertCanReviewInbox: jest
          .fn()
          .mockRejectedValue(new Error('reviewer authority must not be required')),
      };
      email = {
        withdrawAgentInboxDraft: jest.fn().mockResolvedValue({ withdrawn: true, draft }),
        getAgentInboxDraft: jest.fn().mockResolvedValue({ ...draft, state: 'pending' }),
      };
      t = new EmailOpsTools(
        membership as any,
        email as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
    });

    // One user (uid-pat), several credentials. The staging PAT holds only the
    // staging scope; the reviewer PAT of the SAME user also holds
    // agent-inbox:approve; the human session is the same person signed in.
    const stagingPat = (id = 'pat-legal-1') =>
      ({
        __ucUid: 'uid-pat',
        __patAuth: { id, scopes: ['mail:read', 'mail:write'], expiresAt: null, revokedAt: null },
      }) as any;
    const reviewerPat = {
      __ucUid: 'uid-pat',
      __patAuth: {
        id: 'pat-reviewer-1',
        scopes: ['mail:write', 'agent-inbox:approve'],
        expiresAt: null,
        revokedAt: null,
      },
    } as any;
    const humanSession = { __ucUid: 'uid-pat' } as any;
    const serviceToken = { __ucUid: 'legal-ops-service', __clientId: 'legal-ops-service' } as any;

    it('withdraws with member authority only and forwards the PAT credential identity + reference', async () => {
      const result = await t.withdrawAgentInboxDraft(stagingPat(), {
        workspace_id: 'requested-ws',
        external_source: 'legal-ops',
        external_ref: 'invitation-1',
        note: 'signer signed',
      });
      expect(result).toEqual({ ok: true, withdrawn: true, draft });
      expect(membership.resolveAndAuthorize).toHaveBeenCalledWith(
        expect.anything(),
        'requested-ws',
      );
      expect(membership.assertCanReviewInbox).not.toHaveBeenCalled();
      expect(email.withdrawAgentInboxDraft).toHaveBeenCalledWith(
        'ws-1',
        'uid-pat',
        'pat:pat-legal-1',
        'legal-ops',
        'invitation-1',
        'signer signed',
      );
    });

    it('binds a service account (client credentials token) by its client id, never its user', async () => {
      await t.withdrawAgentInboxDraft(serviceToken, {
        external_source: 'legal-ops',
        external_ref: 'invitation-1',
      });
      expect(email.withdrawAgentInboxDraft).toHaveBeenCalledWith(
        'ws-1',
        'legal-ops-service',
        'client:legal-ops-service',
        'legal-ops',
        'invitation-1',
        null,
      );
    });

    it('refuses a reviewer PAT of the same user: it rejects instead, and the service is never asked', async () => {
      const result = await t.withdrawAgentInboxDraft(reviewerPat, {
        external_source: 'legal-ops',
        external_ref: 'invitation-1',
      });
      expect(result).toMatchObject({ ok: false });
      expect((result as { reason: string }).reason).toMatch(/reject/i);
      expect(email.withdrawAgentInboxDraft).not.toHaveBeenCalled();
    });

    it('refuses a signed-in person (a reviewer credential): reject_agent_inbox_item is the path', async () => {
      const result = await t.withdrawAgentInboxDraft(humanSession, {
        external_source: 'legal-ops',
        external_ref: 'invitation-1',
      });
      expect(result).toMatchObject({ ok: false });
      expect((result as { reason: string }).reason).toMatch(/reject/i);
      expect(email.withdrawAgentInboxDraft).not.toHaveBeenCalled();
    });

    it('a second PAT of the same user carries its own identity, so the service answers not found (no leak)', async () => {
      email.withdrawAgentInboxDraft.mockResolvedValue(null);
      const result = await t.withdrawAgentInboxDraft(stagingPat('pat-other-2'), {
        external_source: 'legal-ops',
        external_ref: 'invitation-1',
      });
      expect(result).toMatchObject({ ok: false });
      expect((result as { reason: string }).reason).toMatch(/not found/i);
      expect(email.withdrawAgentInboxDraft).toHaveBeenCalledWith(
        'ws-1',
        'uid-pat',
        'pat:pat-other-2',
        'legal-ops',
        'invitation-1',
        null,
      );
    });

    it('reads one draft by reference without composing, fenced to the same credential', async () => {
      const result = await t.getAgentInboxDraft(stagingPat(), {
        external_source: 'legal-ops',
        external_ref: 'invitation-1',
      });
      expect(result).toEqual({ ok: true, draft: { ...draft, state: 'pending' } });
      expect(email.getAgentInboxDraft).toHaveBeenCalledWith(
        'ws-1',
        'uid-pat',
        'pat:pat-legal-1',
        'legal-ops',
        'invitation-1',
      );
      email.getAgentInboxDraft.mockResolvedValue(null);
      expect(
        await t.getAgentInboxDraft(stagingPat(), {
          external_source: 'legal-ops',
          external_ref: 'missing',
        }),
      ).toMatchObject({ ok: false });
      // A human session has no application credential: nothing to match.
      email.getAgentInboxDraft.mockClear();
      expect(
        await t.getAgentInboxDraft(humanSession, {
          external_source: 'legal-ops',
          external_ref: 'invitation-1',
        }),
      ).toMatchObject({ ok: false });
      expect(email.getAgentInboxDraft).not.toHaveBeenCalled();
    });

    it('resolves workspace authorization before touching a draft', async () => {
      membership.resolveAndAuthorize.mockRejectedValue(new ForbiddenException());
      await expect(
        t.withdrawAgentInboxDraft(stagingPat(), {
          external_source: 'legal-ops',
          external_ref: 'invitation-1',
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(email.withdrawAgentInboxDraft).not.toHaveBeenCalled();
    });

    it('lists the withdrawn slice of the queue', async () => {
      const list = { listAgentInbox: jest.fn().mockResolvedValue([]) };
      const lister = new EmailOpsTools(
        membership as any,
        list as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      await lister.listAgentInbox({ __ucUid: 'uid-1' } as any, { state: 'withdrawn' });
      expect(list.listAgentInbox).toHaveBeenCalledWith('ws-1', 'uid-1', AgentInboxState.WITHDRAWN, {
        messageIds: undefined,
        externalSource: undefined,
      });
    });
  });
});

describe('EmailOpsTools approvals need positive human evidence (MCP door)', () => {
  const ws = 'ws-1';
  function build() {
    const membership = {
      assertCanReviewInbox: jest.fn().mockResolvedValue(ws),
      resolveWithRole: jest.fn().mockResolvedValue({ workspaceId: ws, role: WorkspaceRole.ADMIN }),
    } as any;
    const email = {
      peekAgentInboxKind: jest.fn().mockResolvedValue(null),
      approveAgentInboxItem: jest.fn().mockResolvedValue({ approved: true }),
      bulkApproveAgentInboxItems: jest.fn().mockResolvedValue({ approved: 1 }),
      rejectAgentInboxItem: jest.fn().mockResolvedValue({ rejected: true }),
      approveSendKit: jest.fn().mockResolvedValue({ approved: true }),
      rejectSendKit: jest.fn().mockResolvedValue({ rejected: true }),
    } as any;
    const t = new EmailOpsTools(
      membership,
      email,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { t, email };
  }
  const client = { __ucUid: 'u1', __clientId: 'svc-app' } as any;
  const pat = { __ucUid: 'u1', __patAuth: { id: 'p1', scopes: ['agent-inbox:approve'] } } as any;
  const person = { __ucUid: 'u1', __humanSession: true } as any;
  const kit = { kit_id: 'k1', template_sha256: 'x'.repeat(64) };

  it('refuses a client-credentials token on every approve/reject door', async () => {
    const { t, email } = build();
    const msg = "approvals need a person's sign-in";
    await expect(t.approveAgentInboxItem(client, { item_id: 'i1' })).rejects.toThrow(msg);
    await expect(t.bulkApproveAgentInboxItems(client, { item_ids: ['i1'] })).rejects.toThrow(msg);
    await expect(t.rejectAgentInboxItem(client, { item_id: 'i1' })).rejects.toThrow(msg);
    await expect(t.approveSendKit(client, kit)).rejects.toThrow(ForbiddenException);
    await expect(t.rejectSendKit(client, { kit_id: 'k1' })).rejects.toThrow(ForbiddenException);
    expect(email.approveAgentInboxItem).not.toHaveBeenCalled();
    expect(email.bulkApproveAgentInboxItems).not.toHaveBeenCalled();
    expect(email.rejectAgentInboxItem).not.toHaveBeenCalled();
    expect(email.approveSendKit).not.toHaveBeenCalled();
    expect(email.rejectSendKit).not.toHaveBeenCalled();
  });

  it('refuses a credential with no client marker and no human evidence (same as REST)', async () => {
    const { t, email } = build();
    const unclassified = { __ucUid: 'u1', azp: 'some-app' } as any;
    await expect(t.approveAgentInboxItem(unclassified, { item_id: 'i1' })).rejects.toThrow(
      ForbiddenException,
    );
    await expect(t.bulkApproveAgentInboxItems(unclassified, { item_ids: ['i1'] })).rejects.toThrow(
      ForbiddenException,
    );
    await expect(t.rejectAgentInboxItem(unclassified, { item_id: 'i1' })).rejects.toThrow(
      ForbiddenException,
    );
    expect(email.approveAgentInboxItem).not.toHaveBeenCalled();
    expect(email.bulkApproveAgentInboxItems).not.toHaveBeenCalled();
    expect(email.rejectAgentInboxItem).not.toHaveBeenCalled();
  });

  it('refuses a PAT without the reviewer scope', async () => {
    const { t } = build();
    const bare = { __ucUid: 'u1', __patAuth: { id: 'p2', scopes: ['mail:read'] } } as any;
    await expect(t.rejectAgentInboxItem(bare, { item_id: 'i1' })).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('leaves a PAT holding agent-inbox:approve unchanged', async () => {
    const { t, email } = build();
    await expect(t.rejectAgentInboxItem(pat, { item_id: 'i1' })).resolves.toMatchObject({
      ok: true,
    });
    await expect(t.bulkApproveAgentInboxItems(pat, { item_ids: ['i1'] })).resolves.toBeDefined();
    expect(email.bulkApproveAgentInboxItems.mock.calls[0][5]).toBe(true);
    await expect(t.approveSendKit(pat, kit)).rejects.toThrow(ForbiddenException);
  });

  it('leaves a verified person session unchanged', async () => {
    const { t, email } = build();
    await expect(t.rejectAgentInboxItem(person, { item_id: 'i1' })).resolves.toMatchObject({
      ok: true,
    });
    await expect(t.bulkApproveAgentInboxItems(person, { item_ids: ['i1'] })).resolves.toBeDefined();
    expect(email.bulkApproveAgentInboxItems.mock.calls[0][5]).toBe(false);
    await expect(t.approveSendKit(person, kit)).resolves.toBeDefined();
    await expect(t.rejectSendKit(person, { kit_id: 'k1' })).resolves.toBeDefined();
    await expect(t.approveAgentInboxItem(person, { item_id: 'i1' })).resolves.toMatchObject({
      ok: false,
    });
  });
});
