import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { MembershipStatus, ScheduledSendState, WorkspaceRole } from '@prisma/client';
import { CalendarBridgeClient } from '../calendar/calendar-bridge.client';
import { ConnectedAccountsService } from '../connected-accounts/connected-accounts.service';
import { EmailService } from '../email/email.service';
import { MailProviderPort } from '../mail-provider/mail-provider.port';
import { MemberRemovalService } from '../provisioning/member-removal.service';
import { StalwartPort } from '../stalwart/stalwart.port';
import { Harness, openHarness } from '../../test/removed-member-harness';
import { SchedulingService } from './scheduling.service';

/**
 * EOREM-6 on a real PostgreSQL: a send a person scheduled does not go out
 * after they were removed from the workspace. The real scheduler and the real
 * compose path run; only the mail engine is a recorder.
 */
describe('a removed member’s scheduled send does not go out (EOREM-6)', () => {
  let h: Harness;
  let scheduling: SchedulingService;
  let removal: MemberRemovalService;
  const sent: { from: string; to: string }[] = [];

  const stalwart = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === 'isConfigured') return () => true;
        if (prop === 'send') {
          return async (mailbox: string, request: { toAddress: string }) => {
            sent.push({ from: mailbox, to: request.toAddress });
            return {
              accepted: true,
              providerMessageId: `p-${randomUUID()}`,
              threadId: `t-${randomUUID()}`,
              lane: 'stalwart',
              reason: null,
            };
          };
        }
        return async () => null;
      },
    },
  ) as unknown as StalwartPort;

  beforeAll(async () => {
    h = await openHarness('ss');
    const provider = { handles: () => false } as unknown as MailProviderPort;
    const email = new EmailService(
      h.admin,
      stalwart,
      {
        approveCleanupBatch: jest.fn(),
        undoBatch: jest.fn(),
      } as unknown as ConnectedAccountsService,
      provider,
    );
    scheduling = new SchedulingService(h.admin, stalwart, provider, email);
    removal = new MemberRemovalService(
      h.admin,
      { revokeKey: jest.fn() } as unknown as CalendarBridgeClient,
      new ConfigService({ EMAIL_OPS_TENANCY_ENABLED: 'true' }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });

  /** A workspace, a member with their own mailbox, and a send they scheduled that is due now. */
  async function dueSend(opts: { local?: boolean } = {}) {
    const ws = await h.workspace();
    const person = await h.user('ada', { local: opts.local });
    const key = person.keycloakId ?? person.id;
    await h.member(ws, key, WorkspaceRole.MEMBER);
    const to = `customer-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`;
    const mailbox = await h.admin.mailboxAccount.create({
      data: {
        workspaceId: ws,
        emailAddress: `ada-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`,
        provider: 'stalwart',
        ownerKind: 'HUMAN',
        ownerKey: key,
        kind: 'human',
        isDefault: true,
      },
    });
    const row = await h.admin.scheduledSend.create({
      data: {
        workspaceId: ws,
        mailboxId: mailbox.id,
        payload: { toAddress: to, subject: 'Quarterly numbers', body: 'Attached.' },
        sendAt: new Date(Date.now() - 60_000),
        createdBy: key,
      },
    });
    const state = async () =>
      (await h.admin.scheduledSend.findUniqueOrThrow({ where: { id: row.id } })).state;
    const mailTo = () => sent.filter((mail) => mail.to.includes(to)).length;
    return { ws, person, key, state, mailTo };
  }

  it('an ACTIVE member’s scheduled send goes out (the path works)', async () => {
    const { state, mailTo } = await dueSend();
    await scheduling.fireDueScheduledSends();
    expect(await state()).toBe(ScheduledSendState.SENT);
    expect(mailTo()).toBe(1);
  });

  it('removed before it is due: cancelled, and no mail leaves', async () => {
    const { ws, key, state, mailTo } = await dueSend();
    await removal.remove(ws, key);
    await scheduling.fireDueScheduledSends();
    expect(await state()).toBe(ScheduledSendState.CANCELLED);
    expect(mailTo()).toBe(0);
    // A later tick does not pick it up again.
    await scheduling.fireDueScheduledSends();
    expect(await state()).toBe(ScheduledSendState.CANCELLED);
    expect(mailTo()).toBe(0);
  });

  it('removed under their OTHER key (scheduled as a local account, linked since): cancelled', async () => {
    const { ws, person, state, mailTo } = await dueSend({ local: true });
    // Linked to Keycloak after scheduling, then removed by the Keycloak subject.
    const sub = `kc-${h.tag}-${randomUUID().slice(0, 8)}`;
    await h.admin.user.update({ where: { id: person.id }, data: { keycloakId: sub } });
    await removal.remove(ws, sub);
    await scheduling.fireDueScheduledSends();
    expect(await state()).toBe(ScheduledSendState.CANCELLED);
    expect(mailTo()).toBe(0);
  });

  it('scheduled under the Keycloak subject while the membership is under the user id: cancelled', async () => {
    const { ws, person, key, state, mailTo } = await dueSend();
    // The membership row is the one from before the account was linked.
    await h.admin.membership.update({
      where: { userKey_workspaceId: { userKey: key, workspaceId: ws } },
      data: { userKey: person.id },
    });
    await removal.remove(ws, person.id);
    expect(await h.row(ws, key)).toBeNull();
    await scheduling.fireDueScheduledSends();
    expect(await state()).toBe(ScheduledSendState.CANCELLED);
    expect(mailTo()).toBe(0);
  });

  it('a paused (SUSPENDED) creator sends nothing either', async () => {
    const { ws, key, state, mailTo } = await dueSend();
    await h.admin.membership.update({
      where: { userKey_workspaceId: { userKey: key, workspaceId: ws } },
      data: { status: MembershipStatus.SUSPENDED },
    });
    await scheduling.fireDueScheduledSends();
    expect(await state()).toBe(ScheduledSendState.CANCELLED);
    expect(mailTo()).toBe(0);
  });
});
