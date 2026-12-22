import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { WorkspaceRole } from '@prisma/client';
import { CalendarBridgeClient } from '../calendar/calendar-bridge.client';
import { Harness, openHarness } from '../../test/removed-member-harness';
import { MemberRemovalService } from './member-removal.service';

/**
 * EO-REMOVAL-DEACTIVATE-1 on a real PostgreSQL: with
 * `EO_REMOVAL_DEACTIVATES_MAILBOXES` ON, a member removal also deactivates
 * the mailboxes the removed person OWNS in that workspace (the same write
 * `deactivateOwnedMailboxes` makes: active false, inboundCursor null, the row
 * kept). Ownership is the disconnect rule: `ownerKind: HUMAN` and `ownerKey`
 * one of the person's keys. With the flag OFF (the default) a removal leaves
 * those rows active exactly as it does today.
 */
describe('a removal deactivates the owned mailboxes only behind the flag (EO-REMOVAL-DEACTIVATE-1)', () => {
  let h: Harness;
  const bridge = { revokeKey: jest.fn() } as unknown as CalendarBridgeClient;
  const ACTOR = 'actor-9f3c-eo-removal-deactivate';

  beforeAll(async () => {
    h = await openHarness('rmdm');
  });
  afterAll(async () => {
    await h?.close();
  });

  async function mailbox(
    workspaceId: string,
    ownerKind: 'HUMAN' | 'AGENT' | 'SHARED',
    ownerKey: string | null,
  ): Promise<string> {
    const row = await h.admin.mailboxAccount.create({
      data: {
        workspaceId,
        emailAddress: `box-${randomUUID().slice(0, 8)}@${h.tag}.eorem.example`,
        provider: ownerKind === 'HUMAN' ? 'gmail' : 'stalwart',
        ownerKind,
        ownerKey,
        kind: ownerKind === 'HUMAN' ? 'personal' : 'shared',
        active: true,
        inboundCursor: '2026-01-01T00:00:00.000Z',
      },
    });
    return row.id;
  }

  /** One workspace where `ada` owns two mailboxes, bob owns one, plus shared. */
  async function fixture(): Promise<{
    here: string;
    elsewhere: string;
    adaId: string;
    adaKey: string;
    ownedHere: string[];
    bobHere: string;
    sharedHere: string;
    agentHere: string;
    adaElsewhere: string;
  }> {
    const here = await h.workspace();
    const elsewhere = await h.workspace();
    const ada = await h.user('ada');
    const bob = await h.user('bob');
    await h.member(here, ada.keycloakId!, WorkspaceRole.MEMBER);
    await h.member(here, bob.keycloakId!, WorkspaceRole.MEMBER);
    await h.member(elsewhere, ada.keycloakId!);
    // Ada owns two mailboxes here, one keyed by her keycloakId, one by her
    // user id: ownership matches EVERY key the person is known by.
    const ownedHere = [
      await mailbox(here, 'HUMAN', ada.keycloakId!),
      await mailbox(here, 'HUMAN', ada.id),
    ];
    const bobHere = await mailbox(here, 'HUMAN', bob.keycloakId!);
    const sharedHere = await mailbox(here, 'SHARED', null);
    const agentHere = await mailbox(here, 'AGENT', 'agent-some-key');
    const adaElsewhere = await mailbox(elsewhere, 'HUMAN', ada.keycloakId!);
    return {
      here,
      elsewhere,
      adaId: ada.id,
      adaKey: ada.keycloakId!,
      ownedHere,
      bobHere,
      sharedHere,
      agentHere,
      adaElsewhere,
    };
  }

  const state = async (id: string) =>
    h.admin.mailboxAccount.findUniqueOrThrow({
      where: { id },
      select: { active: true, inboundCursor: true },
    });

  // The flag lane reads through ConfigService first (same idiom as
  // tenancyEnabled in this service): an unset variable is the OFF default.
  async function service(flag: string | undefined): Promise<MemberRemovalService> {
    const env: Record<string, string> = { EMAIL_OPS_TENANCY_ENABLED: 'true' };
    if (flag !== undefined) env.EO_REMOVAL_DEACTIVATES_MAILBOXES = flag;
    return new MemberRemovalService(await h.runtime('UTC'), bridge, new ConfigService(env));
  }

  it('flag OFF (default): a removal leaves the person mailboxes active - today behavior pinned', async () => {
    const f = await fixture();
    const result = await (await service(undefined)).remove(f.here, f.adaKey, {
      actorUcUid: ACTOR,
    });
    expect(result.removed).toBe(true);

    for (const id of [...f.ownedHere, f.bobHere, f.sharedHere, f.agentHere, f.adaElsewhere]) {
      expect(await state(id)).toEqual({ active: true, inboundCursor: '2026-01-01T00:00:00.000Z' });
    }
    // No audit row: nothing was deactivated.
    expect(
      await h.admin.agentActionEvent.count({
        where: { workspaceId: f.here, detail: { contains: 'member_removal_deactivate' } },
      }),
    ).toBe(0);
  });

  it('flag ON: the person owned mailboxes in THAT workspace go inactive with history kept; another member mailbox and the same person in ANOTHER workspace stay active; the audit names actor and count', async () => {
    const f = await fixture();
    const result = await (await service('true')).remove(f.here, f.adaKey, { actorUcUid: ACTOR });
    expect(result.removed).toBe(true);

    // The owned rows are deactivated with the disconnect write...
    for (const id of f.ownedHere) {
      expect(await state(id)).toEqual({ active: false, inboundCursor: null });
    }
    // ...and kept: history stays, no row is deleted.
    for (const id of f.ownedHere) {
      expect(
        await h.admin.$queryRaw`SELECT 1 FROM "mailbox_accounts" WHERE "id" = ${id}`,
      ).toHaveLength(1);
    }
    // Never another member's mailbox, never a SHARED or AGENT one, never the
    // same person's mailbox in another workspace.
    for (const id of [f.bobHere, f.sharedHere, f.agentHere, f.adaElsewhere]) {
      expect(await state(id)).toEqual({ active: true, inboundCursor: '2026-01-01T00:00:00.000Z' });
    }

    // The audit row names the actor and the count, in this workspace only.
    const audits = await h.admin.agentActionEvent.findMany({
      where: { workspaceId: f.here, kind: 'MAILBOX_UPDATED' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].actorUcUid).toBe(ACTOR);
    expect(JSON.parse(audits[0].detail!)).toEqual({
      action: 'member_removal_deactivate',
      actor: ACTOR,
      subject: f.adaKey,
      mailboxes_deactivated: f.ownedHere.length,
    });
    expect(
      await h.admin.agentActionEvent.count({
        where: { workspaceId: f.elsewhere, kind: 'MAILBOX_UPDATED' },
      }),
    ).toBe(0);
  });

  it('flag ON: an explicitly falsy value (off/0/no/false) keeps today behavior', async () => {
    for (const word of ['off', '0', 'no', 'False ']) {
      const f = await fixture();
      const svc = new MemberRemovalService(
        await h.runtime('UTC'),
        bridge,
        new ConfigService({
          EMAIL_OPS_TENANCY_ENABLED: 'true',
          EO_REMOVAL_DEACTIVATES_MAILBOXES: word,
        }),
      );
      await svc.remove(f.here, f.adaKey, { actorUcUid: ACTOR });
      for (const id of f.ownedHere) {
        expect((await state(id)).active).toBe(true);
      }
    }
  });
});
