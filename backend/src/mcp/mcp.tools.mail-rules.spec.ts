import { BadRequestException, NotFoundException } from '@nestjs/common';
import { User } from '@prisma/client';
import { MembershipService } from '../common/workspace/membership.service';
import { MailRulesService } from '../mail-rules/mail-rules.service';
import { MailRulesTools } from './mcp.tools';

/**
 * MailRulesTools dispatch: the MCP twin of the rules REST routes. These specs
 * pin the seam only — workspace resolution via the membership gate, snake_case
 * pass-through into the SAME MailRulesService the REST controller uses, the
 * standard not-found shapes, and that service validation errors surface (never
 * swallowed). Rule semantics themselves are covered by the mail-rules specs.
 */
describe('MailRulesTools', () => {
  const user = {
    id: 'u1',
    email: 'user@example.test',
    __ucUid: 'uc-user-1',
  } as unknown as User;

  const ruleView = {
    id: 'rule-1',
    mailbox_id: 'mb-1',
    name: 'Newsletters to archive',
    enabled: true,
    priority: 10,
    match: { all: [{ field: 'fromDomain', op: 'equals', value: 'news.test' }] },
    actions: [{ type: 'ARCHIVE' }],
    hit_count: 0,
    last_hit_at: null,
    created_at: '2026-07-18T12:00:00.000Z',
    updated_at: '2026-07-18T12:00:00.000Z',
  };

  const membership = {
    resolveAndAuthorize: jest.fn(),
  } as unknown as MembershipService;

  const mailRules = {
    list: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
    processingFor: jest.fn(),
  } as unknown as MailRulesService;

  // The on/off sentence the tools attach to a rule's processing state. The
  // 'on' copy is the exact one feature-flags.inboundProcessingNote returns.
  const ON_NOTE = 'Rules run automatically on new mail for this mailbox.';

  beforeEach(() => {
    jest.clearAllMocks();
    (membership.resolveAndAuthorize as jest.Mock).mockResolvedValue('ws-1');
    // Default: the mailbox processes automatically, so every tool's note is the
    // 'on' sentence.
    (mailRules.processingFor as jest.Mock).mockResolvedValue('on');
  });

  function tools() {
    return new MailRulesTools(membership, mailRules);
  }

  it('lists a mailbox’s rules through the resolved workspace (same service as REST) + processing', async () => {
    // list answers { rules, processing }; the tool folds it into count + note.
    (mailRules.list as jest.Mock).mockResolvedValue({ rules: [ruleView], processing: 'on' });

    await expect(
      tools().listMailRules(user, { workspace_id: 'ws-1', mailbox_id: 'mb-1' }),
    ).resolves.toEqual({
      rules: [ruleView],
      count: 1,
      processing: 'on',
      processing_note: ON_NOTE,
    });

    expect(membership.resolveAndAuthorize).toHaveBeenCalledWith(user, 'ws-1');
    expect(mailRules.list).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'mb-1');
  });

  it('creates through the service with the REST input shape', async () => {
    (mailRules.create as jest.Mock).mockResolvedValue(ruleView);

    await expect(
      tools().createMailRule(user, {
        mailbox_id: 'mb-1',
        name: 'Newsletters to archive',
        match: { all: [{ field: 'fromDomain', op: 'equals', value: 'news.test' }] },
        actions: [{ type: 'ARCHIVE' }],
        enabled: true,
        priority: 10,
      }),
    // The rule's fields ride at the top level (plus processing + note), not in
    // a { rule: ... } wrapper.
    ).resolves.toEqual({ ...ruleView, processing: 'on', processing_note: ON_NOTE });

    expect(mailRules.create).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'mb-1', {
      name: 'Newsletters to archive',
      enabled: true,
      priority: 10,
      match: { all: [{ field: 'fromDomain', op: 'equals', value: 'news.test' }] },
      actions: [{ type: 'ARCHIVE' }],
    });
    // The tool also resolves the mailbox's processing state to attach the note,
    // and it does so BEFORE the write (a failed read must not leave a rule
    // behind it could not verify).
    expect(mailRules.processingFor).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'mb-1');
    expect((mailRules.processingFor as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (mailRules.create as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it('create: a failed state read throws and writes nothing', async () => {
    (mailRules.processingFor as jest.Mock).mockRejectedValue(
      new NotFoundException('mailbox not found in this workspace'),
    );
    (mailRules.create as jest.Mock).mockResolvedValue(ruleView);

    await expect(
      tools().createMailRule(user, {
        mailbox_id: 'mb-1',
        name: 'Newsletters to archive',
        match: { all: [{ field: 'fromDomain', op: 'equals', value: 'news.test' }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).rejects.toThrow(NotFoundException);
    expect(mailRules.create).not.toHaveBeenCalled();
  });

  it('update: a failed state read throws and updates nothing', async () => {
    (mailRules.processingFor as jest.Mock).mockRejectedValue(
      new NotFoundException('mailbox not found in this workspace'),
    );
    (mailRules.update as jest.Mock).mockResolvedValue(ruleView);

    await expect(
      tools().updateMailRule(user, { mailbox_id: 'mb-1', rule_id: 'rule-1', enabled: false }),
    ).rejects.toThrow(NotFoundException);
    expect(mailRules.update).not.toHaveBeenCalled();
  });

  it('delete: a failed state read throws and deletes nothing', async () => {
    (mailRules.processingFor as jest.Mock).mockRejectedValue(
      new NotFoundException('mailbox not found in this workspace'),
    );
    (mailRules.remove as jest.Mock).mockResolvedValue(true);

    await expect(
      tools().deleteMailRule(user, { mailbox_id: 'mb-1', rule_id: 'rule-1' }),
    ).rejects.toThrow(NotFoundException);
    expect(mailRules.remove).not.toHaveBeenCalled();
  });

  it('passes NOTIFY and FORWARD_COPY actions through unchanged', async () => {
    (mailRules.create as jest.Mock).mockResolvedValue(ruleView);
    const actions = [
      { type: 'NOTIFY', value: 'Review this message' },
      { type: 'FORWARD_COPY', value: 'ops@acme.test' },
    ];

    await tools().createMailRule(user, {
      mailbox_id: 'mb-1',
      name: 'Alert and forward',
      match: { all: [{ field: 'subject', op: 'contains', value: 'urgent' }] },
      actions,
    });

    expect(mailRules.create).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'mb-1', {
      name: 'Alert and forward',
      enabled: undefined,
      priority: undefined,
      match: { all: [{ field: 'subject', op: 'contains', value: 'urgent' }] },
      actions,
    });
  });

  it('surfaces the service’s validation error on create (never swallowed)', async () => {
    (mailRules.create as jest.Mock).mockRejectedValue(
      new BadRequestException('actions must contain at least one valid action'),
    );

    await expect(
      tools().createMailRule(user, {
        mailbox_id: 'mb-1',
        name: 'Bad rule',
        match: { all: [{ field: 'from', op: 'equals', value: 'a@b.test' }] },
        actions: [],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('maps a null update to the standard not-found shape (still carrying the note)', async () => {
    (mailRules.update as jest.Mock).mockResolvedValue(null);

    await expect(
      tools().updateMailRule(user, { mailbox_id: 'mb-1', rule_id: 'missing', enabled: false }),
    ).resolves.toEqual({
      status: 'not_found',
      reason: 'rule not found in this mailbox',
      processing: 'on',
      processing_note: ON_NOTE,
    });
  });

  it('attaches the off note when the mailbox does not process automatically', async () => {
    const OFF_NOTE =
      'Rules are saved but do not run yet: automatic processing is switched off for this mailbox.';
    (mailRules.processingFor as jest.Mock).mockResolvedValue('off');
    (mailRules.create as jest.Mock).mockResolvedValue(ruleView);

    await expect(
      tools().createMailRule(user, {
        mailbox_id: 'mb-1',
        name: 'Saved not running',
        match: { all: [{ field: 'fromDomain', op: 'equals', value: 'news.test' }] },
        actions: [{ type: 'ARCHIVE' }],
      }),
    ).resolves.toEqual({ ...ruleView, processing: 'off', processing_note: OFF_NOTE });
  });

  it('maps delete to { ok:true } or the standard not-found reason (both carry the note)', async () => {
    (mailRules.remove as jest.Mock).mockResolvedValueOnce(true);
    await expect(
      tools().deleteMailRule(user, { mailbox_id: 'mb-1', rule_id: 'rule-1' }),
    ).resolves.toEqual({ ok: true, processing: 'on', processing_note: ON_NOTE });
    expect(mailRules.remove).toHaveBeenCalledWith('ws-1', 'uc-user-1', 'mb-1', 'rule-1');

    (mailRules.remove as jest.Mock).mockResolvedValueOnce(false);
    await expect(
      tools().deleteMailRule(user, { mailbox_id: 'mb-1', rule_id: 'missing' }),
    ).resolves.toEqual({
      ok: false,
      reason: 'rule not found in this mailbox',
      processing: 'on',
      processing_note: ON_NOTE,
    });
  });
});
