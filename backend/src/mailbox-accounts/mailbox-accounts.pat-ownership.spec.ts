import { ForbiddenException } from '@nestjs/common';
import { WorkspaceRole } from '@prisma/client';
import { MailboxAccountsController } from './mailbox-accounts.controller';
import { PAT_HUMAN_SESSION_REQUIRED } from '../common/decorators/human-session-only.decorator';

describe('EO-PATSCOPE-1 F2: a PAT cannot change mailbox ownership', () => {
  // EO-VIS-1 (BATCH V R4-1): PATCH looks the mailbox up manage-aware.
  const mailboxes: any = {
    getMailbox: jest.fn(),
    getManagedMailbox: jest.fn(),
    assertValidAddress: jest.fn(),
  };
  const controller = new MailboxAccountsController(
    mailboxes,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const pat: any = { id: 'u1', email: 'owner@example.com', __patAuth: { id: 'p1', scopes: ['*'] } };

  const code = async (p: Promise<unknown>) => {
    const e: any = await p.catch((x) => x);
    expect(e).toBeInstanceOf(ForbiddenException);
    return e.getResponse().code;
  };

  it.each([{ owner_key: 'someone' }, { owner_kind: 'HUMAN' }])(
    'PATCH with %o from a PAT -> 403 code',
    async (body) => {
      expect(
        await code(controller.update('ws1', pat, WorkspaceRole.OWNER, 'mb1', body as any)),
      ).toBe(PAT_HUMAN_SESSION_REQUIRED);
      expect(mailboxes.getMailbox).not.toHaveBeenCalled();
      expect(mailboxes.getManagedMailbox).not.toHaveBeenCalled();
    },
  );

  it('POST with owner_key from a PAT -> 403 code', async () => {
    expect(
      await code(
        controller.create('ws1', pat, WorkspaceRole.OWNER, {
          email_address: 'a@example.com',
          owner_key: 'someone',
        } as any),
      ),
    ).toBe(PAT_HUMAN_SESSION_REQUIRED);
  });

  it('a PAT PATCH without owner fields is not refused by this gate', async () => {
    mailboxes.getMailbox.mockResolvedValue(null);
    mailboxes.getManagedMailbox.mockResolvedValue(null);
    await expect(
      controller.update('ws1', pat, WorkspaceRole.OWNER, 'mb1', { display_name: 'x' } as any),
    ).rejects.toThrow(/not found/i);
  });
});
