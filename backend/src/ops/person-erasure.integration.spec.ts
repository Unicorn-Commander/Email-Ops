import { randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import { erasePerson, personHash } from './person-erasure';
import { isSerializationConflict } from './erase-person';
import { identifier } from './person-erasure.rules';
import { visibleMailboxIds } from '../common/mailbox/mailbox-scope';
import { AgentControlsService } from '../agent-controls/agent-controls.service';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { agentSendKitRefusalReason, AgentSendKitRecord } from '../email/agent-send-kit';

// Deliberately no fallback URL and no describe.skip: missing CI setup is a failure.
if (!process.env.TEST_DATABASE_URL)
  throw new Error('TEST_DATABASE_URL is required for person-erasure tests');
const db = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
const future = new Date('2099-01-01');
let workspace: string;
let otherWorkspace: string;
let people: {
  id: string;
  key: string;
  email: string;
  mailbox: string;
  space: string;
  gmail: string;
  imap: string;
}[];

function options(extra: Record<string, unknown> = {}) {
  return { user: people[0].id, workspace, holdCheck: 'none-found', ...extra };
}

// EO-ERASE-40001-FLAKE-1: these integration files run in parallel against ONE database, so
// PostgreSQL may break any one of them with SQLSTATE 40001. Asking again is the documented
// answer: the conflict rolls the whole transaction back, so a rerun starts clean. This helper
// repeats on 40001 ONLY, at most 5 times with a short pause; every other error, refusals and
// read-back failures included, goes to the test untouched. Product code never reruns an erasure.
async function erasePersonRetrying(
  client: PrismaClient = db,
  extra: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<typeof erasePerson>>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await erasePerson(client, options(extra));
    } catch (error) {
      if (attempt > 5 || !isSerializationConflict(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}

async function snapshot() {
  const result: Record<string, Record<string, unknown>[]> = {};
  for (const model of Prisma.dmmf.datamodel.models) {
    const table = model.dbName ?? model.name;
    let where: Prisma.Sql;
    if (model.fields.some((field) => field.name === 'workspaceId'))
      where = Prisma.sql`"workspaceId" IN (${workspace}, ${otherWorkspace})`;
    else if (table === 'users') where = Prisma.sql`id IN (${Prisma.join(people.map((p) => p.id))})`;
    else if (table === 'external_imap_accounts')
      where = Prisma.sql`"mailboxId" IN (${Prisma.join(people.flatMap((p) => [p.mailbox, p.imap]))})`;
    else if (['space_mailboxes', 'space_agents'].includes(table))
      where = Prisma.sql`"spaceId" IN (${Prisma.join(people.map((p) => p.space))})`;
    else continue;
    const rows = await db.$queryRaw<{ value: Record<string, unknown> }[]>(
      Prisma.sql`SELECT to_jsonb(t) AS value FROM ${identifier(table)} t WHERE ${where} ORDER BY to_jsonb(t)::text`,
    );
    result[table] = rows.map((row) => row.value);
  }
  return result;
}

// Inject work into the REAL interactive transaction. The DB, not a mock, must reject it.
function wrappedTransaction(
  before?: (tx: Prisma.TransactionClient) => Promise<void>,
  after?: (tx: Prisma.TransactionClient) => Promise<void>,
) {
  return new Proxy(db, {
    get(target, property) {
      if (property !== '$transaction') return Reflect.get(target, property);
      return (fn: (tx: Prisma.TransactionClient) => Promise<unknown>, settings: object) =>
        db.$transaction(async (tx) => {
          await before?.(tx);
          const result = await fn(tx);
          await after?.(tx);
          return result;
        }, settings);
    },
  });
}

beforeAll(async () => {
  await db.$connect();
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  workspace = `erase-${randomUUID()}`;
  otherWorkspace = `erase-${randomUUID()}`;
  await db.workspace.createMany({
    data: [workspace, otherWorkspace].map((id) => ({
      id,
      slug: id,
      displayName: 'Fictional test workspace',
    })),
  });
  people = [];
  for (const name of ['alex', 'blair']) {
    const id = `${name}-${randomUUID()}`;
    const person = {
      id,
      key: `subject-${id}`,
      email: `${id}@example.com`,
      mailbox: `mailbox-${id}`,
      space: `space-${id}`,
      gmail: `gmail-${id}`,
      imap: `imap-${id}`,
    };
    people.push(person);
    await db.user.create({
      data: {
        id,
        email: person.email,
        username: id,
        keycloakId: person.key,
        firstName: name,
        lastName: 'Example',
        avatarUrl: 'https://example.com/avatar.png',
        passwordHash: 'fictional',
        kcRefreshTokenEnc: 'fictional',
        kcRefreshUpdatedAt: new Date(),
        lastLoginAt: new Date(),
      },
    });
    await db.membership.create({
      data: { workspaceId: workspace, userKey: person.key, role: 'MEMBER', isDefault: true },
    });
    await db.mailboxAccount.create({
      data: {
        id: person.mailbox,
        workspaceId: workspace,
        emailAddress: person.email,
        ownerKind: 'HUMAN',
        ownerKey: person.key,
        kind: 'human',
      },
    });
    // S1: person-connected PRIVATE accounts, each with locally stored history.
    for (const [mailboxId, provider] of [
      [person.gmail, 'gmail'],
      [person.imap, 'external_imap'],
    ]) {
      await db.mailboxAccount.create({
        data: {
          id: mailboxId,
          workspaceId: workspace,
          emailAddress: `${provider}-${id}@example.com`,
          ownerKind: 'HUMAN',
          ownerKey: person.key,
          provider,
          kind: provider,
        },
      });
      await db.emailMessage.create({
        data: {
          id: `history-${mailboxId}`,
          workspaceId: workspace,
          mailboxAccountId: mailboxId,
          direction: 'RECEIVED',
          status: 'DELIVERED',
          fromAddress: 'third-party@example.com',
          toAddress: `${provider}-${id}@example.com`,
          body: 'Private provider history',
        },
      });
    }
    await db.externalImapAccount.create({
      data: {
        mailboxId: person.imap,
        host: 'imap.example.com',
        username: person.email,
        encryptedPassword: 'fictional',
      },
    });
    await db.personalAccessToken.create({
      data: {
        id: `pat-${id}`,
        userId: id,
        workspaceId: workspace,
        name: 'Fictional token',
        tokenHash: `fictional-${id}`,
        tokenPrefix: 'fictional',
      },
    });
    await db.approvalSession.create({
      data: {
        id: `session-${id}`,
        userId: id,
        workspaceId: workspace,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await db.calendarDeviceKey.create({
      data: {
        workspaceId: workspace,
        mailboxId: person.mailbox,
        label: 'Fictional device',
        davisAppId: `device-${id}`,
        createdById: id,
        expiresAt: future,
      },
    });
    await db.invitation.create({
      data: {
        workspaceId: workspace,
        email: person.email,
        invitedByKey: person.key,
        acceptedByKey: id,
        tokenHash: `invitation-${id}`,
      },
    });
    await db.uiCommand.create({
      data: { workspaceId: workspace, ucUid: person.key, kind: 'NAVIGATE', payload: {} },
    });
    await db.space.create({
      data: { id: person.space, workspaceId: workspace, name: 'Personal', ownerKey: person.key },
    });
    const agent = await db.agent.create({
      data: { workspaceId: workspace, key: `agent-${id}`, displayName: 'Fictional agent' },
    });
    await db.spaceMailbox.create({
      data: { spaceId: person.space, mailboxAccountId: person.mailbox },
    });
    await db.spaceAgent.create({ data: { spaceId: person.space, agentId: agent.id } });
    await db.mailboxGrant.create({
      data: {
        workspaceId: workspace,
        memberKey: person.key,
        mailboxAccountId: person.mailbox,
        grantedByKey: person.key,
      },
    });
    await db.agentGrant.create({
      data: {
        workspaceId: workspace,
        memberKey: person.key,
        agentId: agent.id,
        grantedByKey: person.key,
      },
    });
    await db.emailMessage.create({
      data: {
        id: `sent-${id}`,
        workspaceId: workspace,
        mailboxAccountId: person.mailbox,
        actorUcUid: person.key,
        status: 'SENT',
        fromAddress: person.email,
        toAddress: 'third-party@example.com',
        body: `Correspondence with ${person.email}`,
      },
    });
    await db.emailMessage.create({
      data: {
        id: `draft-${id}`,
        workspaceId: workspace,
        actorUcUid: id,
        direction: 'DRAFT',
        mode: 'DRAFT',
        sendAt: future,
      },
    });
    await db.agentInboxItem.create({
      data: {
        id: `pending-${id}`,
        workspaceId: workspace,
        messageId: `draft-${id}`,
        stagedByCredential: `pat:pat-${id}`,
      },
    });
    await db.agentInboxItem.create({
      data: {
        id: `terminal-${id}`,
        workspaceId: workspace,
        state: 'REJECTED',
        draftedBy: id,
        reviewedByUcUid: person.key,
        stagedByCredential: `pat:pat-${id}`,
      },
    });
    await db.threadDisposition.create({
      data: { workspaceId: workspace, threadId: `thread-${id}`, setByUcUid: person.key },
    });
    await db.senderPolicy.create({
      data: {
        workspaceId: workspace,
        pattern: person.email,
        scope: 'ADDRESS',
        kind: 'BLOCK',
        setByUcUid: id,
      },
    });
    await db.snoozedThread.create({
      data: {
        workspaceId: workspace,
        mailboxId: person.mailbox,
        threadId: `thread-${id}`,
        snoozeUntil: future,
        createdBy: person.key,
      },
    });
    for (const state of ['PENDING', 'CLAIMED', 'SENT'] as const)
      await db.scheduledSend.create({
        data: {
          id: `${state}-${id}`,
          workspaceId: workspace,
          mailboxId: person.mailbox,
          payload: { to: 'recipient@example.com' },
          createdBy: id,
          state,
          sendAt: future,
          claimedAt: state === 'CLAIMED' ? new Date() : null,
        },
      });
    await db.mailRule.create({
      data: {
        workspaceId: workspace,
        mailboxId: person.mailbox,
        name: 'Fictional rule',
        priority: 1,
        match: {},
        actions: [{ type: 'FORWARD_COPY', value: person.email.toUpperCase() }, { type: 'ARCHIVE' }],
        createdBy: id,
      },
    });
    await db.trustedCorrespondent.create({
      data: { workspaceId: workspace, address: person.email, addedByUcUid: person.key },
    });
    await db.trustedCorrespondent.create({
      data: { workspaceId: workspace, address: `friend-${id}@example.com`, addedByUcUid: id },
    });
    await db.agentSendKit.create({
      data: {
        kitId: `kit-${id}`,
        workspaceId: workspace,
        state: 'PROPOSED',
        title: 'Fictional kit',
        proposedBy: id,
        approvedBy: person.key,
        rejectedBy: person.email,
        returnedBy: id,
        templateSha256: 'fictional',
        bodyTemplate: 'Example',
        placeholderRules: {},
        optionalLines: [],
        subjects: ['Example'],
        recipients: [person.email, 'third-party@example.com'],
        recipientHashes: [personHash(person.email), personHash('third-party@example.com')],
        fromAddress: 'mailbox@example.com',
        capPerDay: 1,
        expiresAt: future,
      },
    });
    await db.agentActionEvent.create({
      data: {
        workspaceId: workspace,
        kind: 'APPROVED',
        actorUcUid: person.key,
        detail: 'Fictional audit history',
      },
    });
    await db.mailboxProvisioningRequest.create({
      data: {
        workspaceId: workspace,
        kind: 'HUMAN_MAILBOX',
        payload: {},
        requestedByUcUid: id,
        reviewedByUcUid: person.key,
      },
    });
    await db.cleanupBatch.create({
      data: {
        workspaceId: workspace,
        provider: 'example',
        action: 'TRASH',
        mode: 'review',
        plan: {},
        requestedByUcUid: person.key,
        approvedByUcUid: id,
      },
    });
    await db.standingApproval.create({
      data: {
        workspaceId: workspace,
        campaignKey: `campaign-${id}`,
        mailboxId: person.mailbox,
        fromAddress: 'mailbox@example.com',
        templateSha256: 'fictional',
        bodyTemplate: 'Example',
        placeholderRules: {},
        optionalLines: [],
        subjects: ['Example'],
        recipientRules: {},
        capPerDay: 1,
        expiresAt: new Date(Date.now() + 60_000),
        createdBy: id,
        requestedBy: person.key,
        approvedBy: person.email,
        approvedAt: new Date(),
      },
    });
    const smsAccount = await db.smsAccount.create({
      data: {
        workspaceId: workspace,
        phoneNumber: name === 'alex' ? '+15555550101' : '+15555550102',
        ownerKind: 'HUMAN',
        ownerKey: id,
      },
    });
    await db.smsMessage.create({
      data: {
        workspaceId: workspace,
        smsAccountId: smsAccount.id,
        actorUcUid: person.key,
        body: 'Example',
      },
    });
  }
  // S3: derived contact cache rows naming each person, held in the co-member's mailbox.
  for (const [owner, named] of [
    [people[1], people[0]],
    [people[0], people[1]],
  ])
    await db.mailContact.create({
      data: {
        workspaceId: workspace,
        mailboxAccountId: owner.mailbox,
        email: named.email.toUpperCase(),
        displayName: 'Fictional Example',
      },
    });
  await db.recipientOptOut.create({
    data: { workspaceId: workspace, email: people[0].email, category: 'PRODUCT', source: 'test' },
  });
  await db.suppressedRecipient.create({
    data: {
      workspaceId: workspace,
      email: people[0].email,
      reason: 'UNSUBSCRIBED',
      source: 'test',
    },
  });
  await db.unsubscribeToken.create({
    data: { workspaceId: workspace, tokenHash: `token-${people[0].id}`, email: people[0].email },
  });
  await db.provisioningPolicy.create({
    data: { workspaceId: workspace, updatedByUcUid: people[0].id },
  });
  await seedBystander(people[1], otherWorkspace);
});

/**
 * R-1: the second person also lives in otherWorkspace, with a row in every
 * table an erase rule matches by key or address, so a global erase has a
 * bystander outside the target workspace.
 */
async function seedBystander(person: (typeof people)[number], workspaceId: string) {
  const mailbox = `other-${person.mailbox}`;
  await db.membership.create({ data: { workspaceId, userKey: person.key, role: 'MEMBER' } });
  await db.mailboxAccount.create({
    data: {
      id: mailbox,
      workspaceId,
      emailAddress: person.email,
      ownerKind: 'HUMAN',
      ownerKey: person.key,
      kind: 'human',
    },
  });
  await db.emailMessage.create({
    data: {
      id: `other-sent-${person.id}`,
      workspaceId,
      mailboxAccountId: mailbox,
      actorUcUid: person.key,
      status: 'SENT',
      fromAddress: person.email,
      toAddress: 'third-party@example.com',
      body: 'Fictional bystander correspondence',
    },
  });
  await db.trustedCorrespondent.create({
    data: { workspaceId, address: person.email, addedByUcUid: person.key },
  });
  await db.mailContact.create({
    data: {
      workspaceId,
      mailboxAccountId: mailbox,
      email: person.email,
      displayName: 'Fictional Bystander',
    },
  });
  await db.mailboxGrant.create({
    data: {
      workspaceId,
      memberKey: person.key,
      mailboxAccountId: mailbox,
      grantedByKey: person.key,
    },
  });
  await db.mailRule.create({
    data: {
      workspaceId,
      mailboxId: mailbox,
      name: 'Fictional bystander rule',
      priority: 1,
      match: {},
      actions: [{ type: 'FORWARD_COPY', value: person.email }],
      createdBy: person.id,
    },
  });
  await db.agentSendKit.create({
    data: {
      kitId: `other-kit-${person.id}`,
      workspaceId,
      state: 'APPROVED',
      title: 'Fictional bystander kit',
      proposedBy: person.id,
      approvedBy: person.key,
      templateSha256: 'fictional',
      bodyTemplate: 'Example',
      placeholderRules: {},
      optionalLines: [],
      subjects: ['Example'],
      recipients: [person.email],
      recipientHashes: [personHash(person.email)],
      fromAddress: 'mailbox@example.com',
      capPerDay: 1,
      expiresAt: future,
    },
  });
  await db.standingApproval.create({
    data: {
      workspaceId,
      campaignKey: `other-campaign-${person.id}`,
      mailboxId: mailbox,
      fromAddress: 'mailbox@example.com',
      templateSha256: 'fictional',
      bodyTemplate: 'Example',
      placeholderRules: {},
      optionalLines: [],
      subjects: ['Example'],
      recipientRules: {},
      capPerDay: 1,
      expiresAt: new Date(Date.now() + 60_000),
      createdBy: person.id,
      requestedBy: person.key,
      approvedBy: person.email,
      approvedAt: new Date(),
    },
  });
}

const BYSTANDER_TABLES = [
  'memberships',
  'mailbox_accounts',
  'email_messages',
  'trusted_correspondents',
  'mail_contacts',
  'mailbox_grants',
  'mail_rules',
  'agent_send_kits',
  'standing_approvals',
];

/** Every otherWorkspace row that names the bystander and not the erased person. */
function bystanderRows(snap: Record<string, Record<string, unknown>[]>) {
  const erased = people[0].id.toLowerCase();
  const bystander = people[1].id.toLowerCase();
  const result: Record<string, Record<string, unknown>[]> = {};
  for (const [table, rows] of Object.entries(snap)) {
    result[table] = rows.filter((row) => {
      const text = JSON.stringify(row).toLowerCase();
      return (
        row.workspaceId === otherWorkspace && text.includes(bystander) && !text.includes(erased)
      );
    });
  }
  // Guard against a vacuous pass: the seed must reach every matched table.
  for (const table of BYSTANDER_TABLES)
    expect({ table, seeded: result[table].length > 0 }).toEqual({ table, seeded: true });
  return result;
}
const S4_TABLES = [
  'mailbox_accounts',
  'sms_accounts',
  'invitations',
  'agent_send_kits',
  'mail_rules',
];
afterEach(async () => {
  for (const table of S4_TABLES)
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS eo_erase_test_retain ON ${table}`);
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS eo_erase_test_retain ON email_messages');
  await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS eo_erase_test_retain()');
  await db.emailMessage.deleteMany({ where: { workspaceId: { in: [workspace, otherWorkspace] } } });
  await db.standingApproval.deleteMany({
    where: { workspaceId: { in: [workspace, otherWorkspace] } },
  });
  await db.workspace.deleteMany({ where: { id: { in: [workspace, otherWorkspace] } } });
  await db.user.deleteMany({ where: { id: { in: people.map((person) => person.id) } } });
});

describe('EO-ERASE-1 real PostgreSQL fences', () => {
  it('dry-run reports every table and writes nothing', async () => {
    const before = await snapshot();
    const plan = await erasePersonRetrying(db, { holdCheck: undefined });
    expect(plan.mode).toBe('dry-run');
    expect(plan.counts).toMatchObject({
      users: 1,
      memberships: 1,
      scheduled_sends: 3,
      agent_inbox_items: 2,
      email_messages: 4,
      mailbox_accounts: 3,
      external_imap_accounts: 1,
    });
    expect(Object.keys(plan.counts).length).toBeGreaterThan(20);
    expect(await snapshot()).toEqual(before);
  });

  it('READ ONLY rejects an injected write (fails if the SQL fence is removed)', async () => {
    const before = await snapshot();
    const injected = wrappedTransaction(undefined, async (tx) => {
      await tx.user.update({ where: { id: people[1].id }, data: { firstName: 'Unwanted write' } });
    });
    await expect(erasePersonRetrying(injected)).rejects.toThrow(/read.only/i);
    expect(await snapshot()).toEqual(before);
  });

  it('apply changes exactly the planned rows, preserving the second person and correspondence', async () => {
    const before = await snapshot();
    const plan = await erasePersonRetrying(db);
    const applied = await erasePersonRetrying(db, { apply: true });
    expect(applied.counts).toEqual(plan.counts);
    const after = await snapshot();
    expect(bystanderRows(after)).toEqual(bystanderRows(before));
    // R-2: visit every snapshot table, not only the planned ones; unplanned means 0 changes.
    const counts: Record<string, number> = plan.counts;
    expect(Object.keys(before).length).toBeGreaterThan(Object.keys(counts).length);
    for (const table of Object.keys(before)) {
      const count = counts[table] ?? 0;
      // Comparing canonical DB JSON also catches unplanned changes to another user's columns.
      const changed = before[table].filter(
        (row) => !after[table].some((next) => JSON.stringify(next) === JSON.stringify(row)),
      );
      expect({ table, changed: changed.length }).toEqual({ table, changed: count });
      // Rows naming BOTH people are mixed rows (see the mixed-row test); skip those here.
      const otherRows = before[table].filter((row) => {
        const text = JSON.stringify(row).toLowerCase();
        return text.includes(people[1].id) && !text.includes(people[0].id);
      });
      for (const row of otherRows) expect(after[table]).toContainEqual(row);
    }
    // Independent contract list: deleting a rule must not delete its test oracle.
    const erasedFields: Record<string, string[]> = {
      users: ['email', 'username', 'keycloakId'],
      personal_access_tokens: ['userId'],
      approval_sessions: ['userId'],
      calendar_device_keys: ['createdById'],
      ui_commands: ['ucUid'],
      spaces: ['ownerKey'],
      mailbox_grants: ['memberKey', 'grantedByKey'],
      agent_grants: ['memberKey', 'grantedByKey'],
      mailbox_accounts: ['ownerKey'],
      sms_accounts: ['ownerKey'],
      invitations: ['email', 'invitedByKey', 'acceptedByKey'],
      email_messages: ['actorUcUid'],
      sms_messages: ['actorUcUid'],
      thread_dispositions: ['setByUcUid'],
      sender_policies: ['setByUcUid'],
      snoozed_threads: ['createdBy'],
      scheduled_sends: ['createdBy'],
      mail_rules: ['createdBy'],
      trusted_correspondents: ['address', 'addedByUcUid'],
      agent_inbox_items: ['draftedBy', 'reviewedByUcUid', 'stagedByCredential'],
      agent_send_kits: ['proposedBy', 'approvedBy', 'rejectedBy', 'returnedBy'],
      agent_action_events: ['actorUcUid'],
      provisioning_policies: ['updatedByUcUid'],
      mailbox_provisioning_requests: ['requestedByUcUid', 'reviewedByUcUid'],
      cleanup_batches: ['requestedByUcUid', 'approvedByUcUid'],
      standing_approvals: ['createdBy', 'requestedBy', 'approvedBy', 'revokedBy'],
      mail_contacts: ['email'],
    };
    const forbidden = [people[0].id, people[0].key, people[0].email, `pat:pat-${people[0].id}`];
    for (const [table, columns] of Object.entries(erasedFields)) {
      for (const row of after[table])
        for (const column of columns) {
          const value = String(row[column]);
          const retained = forbidden.some((key) => key.toLowerCase() === value.toLowerCase());
          expect({ table, column, retained }).toEqual({
            table,
            column,
            retained: false,
          });
        }
    }
    // S1: the erased person's stored IMAP credential is gone; the co-member's stays.
    expect(after.external_imap_accounts).toEqual(
      before.external_imap_accounts.filter((row) => row.mailboxId !== people[0].imap),
    );
    const sent = await db.emailMessage.findUniqueOrThrow({ where: { id: `sent-${people[0].id}` } });
    expect(sent).toMatchObject({
      actorUcUid: null,
      fromAddress: people[0].email,
      body: `Correspondence with ${people[0].email}`,
    });
    expect(await db.mailboxAccount.findUnique({ where: { id: people[0].mailbox } })).toMatchObject({
      ownerKind: 'SHARED',
      ownerKey: null,
    });
    expect(await db.membership.findFirst({ where: { userKey: people[0].key } })).toMatchObject({
      status: 'REVOKED',
      revokedAt: expect.any(Date),
    });
    expect(applied.externalSteps.some((step) => step.system === 'Davis')).toBe(true);
  });

  it.each([
    ['missing hold', () => ({ apply: true, holdCheck: undefined }), /hold-check/],
    ['unrelated workspace', () => ({ apply: true, workspace: otherWorkspace }), /unrelated/],
    ['PII in hold reference', () => ({ apply: true, holdCheck: people[0].id }), /identifier/],
  ])('refuses %s with zero writes', async (_name, extra, message) => {
    const before = await snapshot();
    await expect(
      erasePersonRetrying(db, (extra as () => Record<string, unknown>)()),
    ).rejects.toThrow(message as RegExp);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses other ACTIVE memberships until --all-workspaces, then revokes both', async () => {
    await db.membership.create({ data: { workspaceId: otherWorkspace, userKey: people[0].key } });
    // R-1: the erased person also left traces in otherWorkspace, beside the bystander's rows.
    await db.trustedCorrespondent.create({
      data: {
        workspaceId: otherWorkspace,
        address: people[0].email,
        addedByUcUid: people[1].key,
      },
    });
    await db.mailContact.create({
      data: {
        workspaceId: otherWorkspace,
        mailboxAccountId: `other-${people[1].mailbox}`,
        email: people[0].email,
        displayName: 'Fictional Example',
      },
    });
    const before = await snapshot();
    await expect(erasePersonRetrying(db, { apply: true })).rejects.toThrow(/all-workspaces/);
    expect(await snapshot()).toEqual(before);
    await erasePersonRetrying(db, { apply: true, allWorkspaces: true });
    expect(
      await db.membership.count({ where: { userKey: people[0].key, status: 'REVOKED' } }),
    ).toBe(2);
    // The erase reached otherWorkspace, and left the bystander's rows there identical.
    const after = await snapshot();
    for (const [table, column] of [
      ['trusted_correspondents', 'address'],
      ['mail_contacts', 'email'],
    ]) {
      const named = (rows: Record<string, unknown>[]) =>
        rows.filter(
          (row) =>
            row.workspaceId === otherWorkspace &&
            String(row[column]).toLowerCase() === people[0].email.toLowerCase(),
        ).length;
      expect({ table, before: named(before[table]), after: named(after[table]) }).toEqual({
        table,
        before: 1,
        after: 0,
      });
    }
    expect(bystanderRows(after)).toEqual(bystanderRows(before));
  });

  it('repeat apply is a no-op with one ledger holding no raw identity or content', async () => {
    await erasePersonRetrying(db, { apply: true });
    const before = await snapshot();
    expect((await erasePersonRetrying(db, { apply: true })).mode).toBe('no-op');
    expect(await snapshot()).toEqual(before);
    const ledger = await db.agentActionEvent.findUniqueOrThrow({
      where: { id: `person-erasure-v1:${personHash(people[0].id)}` },
    });
    const serialized = JSON.stringify(ledger);
    for (const key of [people[0].id, people[0].key, people[0].email, 'Correspondence'])
      expect(serialized).not.toContain(key);
    expect(JSON.parse(ledger.detail!)).toEqual({
      kind: 'person-erasure-v1',
      subjectSha256: personHash(people[0].id),
      counts: expect.any(Object),
      holdCheck: 'none-found',
    });
  });

  it('cancels PENDING and CLAIMED sends and removes pending drafts; terminal content stays', async () => {
    await erasePersonRetrying(db, { apply: true });
    for (const state of ['PENDING', 'CLAIMED'])
      expect(
        await db.scheduledSend.findUnique({ where: { id: `${state}-${people[0].id}` } }),
      ).toMatchObject({ state: 'CANCELLED', createdBy: null, payload: {}, claimedAt: null });
    expect(
      await db.scheduledSend.findUnique({ where: { id: `SENT-${people[0].id}` } }),
    ).toMatchObject({ state: 'SENT', payload: { to: 'recipient@example.com' } });
    expect(
      await db.agentInboxItem.findUnique({ where: { id: `pending-${people[0].id}` } }),
    ).toBeNull();
    expect(await db.emailMessage.findUnique({ where: { id: `draft-${people[0].id}` } })).toBeNull();
    expect(
      await db.agentInboxItem.findUnique({ where: { id: `terminal-${people[0].id}` } }),
    ).toMatchObject({ state: 'REJECTED', stagedByCredential: null });
    expect(
      await db.agentSendKit.findUnique({ where: { kitId: `kit-${people[0].id}` } }),
    ).toMatchObject({
      state: 'SUPERSEDED',
      proposedBy: null,
      recipients: ['third-party@example.com'],
      recipientHashes: [personHash('third-party@example.com')],
    });
  });

  it('read-back detects a DB trigger retaining attribution and rolls back every change', async () => {
    await db.$executeRawUnsafe(
      `CREATE FUNCTION eo_erase_test_retain() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW."actorUcUid" := OLD."actorUcUid"; RETURN NEW; END $$`,
    );
    await db.$executeRawUnsafe(
      'CREATE TRIGGER eo_erase_test_retain BEFORE UPDATE ON email_messages FOR EACH ROW EXECUTE FUNCTION eo_erase_test_retain()',
    );
    const before = await snapshot();
    await expect(erasePersonRetrying(db, { apply: true })).rejects.toThrow(/Read-back failed/);
    expect(await snapshot()).toEqual(before);
  });

  it('a SQL error aborts the transaction instead of being swallowed', async () => {
    const before = await snapshot();
    const injected = wrappedTransaction(undefined, async (tx) => {
      await tx.$executeRaw`SELECT 1 / 0`;
    });
    await expect(erasePersonRetrying(injected, { apply: true })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });

  it('uses Serializable isolation and a bounded lock timeout', async () => {
    const checked = wrappedTransaction(undefined, async (tx) => {
      const [settings] = await tx.$queryRaw<
        { isolation: string; timeout: string }[]
      >`SELECT current_setting('transaction_isolation') AS isolation, current_setting('lock_timeout') AS timeout`;
      expect(settings).toEqual({ isolation: 'serializable', timeout: '5s' });
    });
    await erasePersonRetrying(checked);
  });

  it('clears only the matched attribution on a mixed-person row', async () => {
    const row = await db.agentInboxItem.create({
      data: {
        workspaceId: workspace,
        state: 'REJECTED',
        draftedBy: people[0].key,
        reviewedByUcUid: people[1].key,
      },
    });
    await erasePersonRetrying(db, { apply: true });
    expect(await db.agentInboxItem.findUnique({ where: { id: row.id } })).toMatchObject({
      draftedBy: null,
      reviewedByUcUid: people[1].key,
    });
  });

  it('accepts historical REVOKED membership but keeps its tombstone', async () => {
    await db.membership.updateMany({
      where: { userKey: people[0].key },
      data: { status: 'REVOKED', revokedAt: new Date() },
    });
    await erasePersonRetrying(db, { apply: true });
    expect(
      await db.membership.count({ where: { userKey: people[0].key, status: 'REVOKED' } }),
    ).toBe(1);
  });

  it('refuses an ordinary application DB role', async () => {
    const before = await snapshot();
    const ordinary = wrappedTransaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL ROLE email_ops_app`;
    });
    await expect(erasePersonRetrying(ordinary, { apply: true })).rejects.toThrow(/BYPASSRLS/);
    expect(await snapshot()).toEqual(before);
  });

  it('S1 deletes private connected accounts so no co-member can see them or their history', async () => {
    await db.membership.updateMany({
      where: { workspaceId: workspace, userKey: people[1].key },
      data: { role: 'ADMIN' },
    });
    const privateIds = [people[0].gmail, people[0].imap];
    const before = await visibleMailboxIds(db, workspace, people[1].key);
    expect(before.filter((id) => privateIds.includes(id))).toEqual([]);
    const applied = await erasePersonRetrying(db, { apply: true });
    const visible = await visibleMailboxIds(db, workspace, people[1].key);
    // The workspace-engine mailbox becomes SHARED and visible; private ones never do.
    expect(visible).toContain(people[0].mailbox);
    expect(visible.filter((id) => privateIds.includes(id))).toEqual([]);
    expect(await db.mailboxAccount.count({ where: { id: { in: privateIds } } })).toBe(0);
    expect(await db.emailMessage.count({ where: { mailboxAccountId: { in: privateIds } } })).toBe(
      0,
    );
    expect(await db.externalImapAccount.findUnique({ where: { mailboxId: people[0].imap } })).toBe(
      null,
    );
    // The co-member's own private accounts are untouched.
    expect(
      await db.mailboxAccount.count({ where: { id: { in: [people[1].gmail, people[1].imap] } } }),
    ).toBe(2);
    expect(applied.externalSteps.map((step) => step.system)).toEqual(
      expect.arrayContaining(['Private provider (gmail)', 'Private provider (external_imap)']),
    );
  });

  it('refuses a person-owned mailbox with an unclassified provider', async () => {
    await db.mailboxAccount.update({
      where: { id: people[0].gmail },
      data: { provider: 'mystery' },
    });
    const before = await snapshot();
    await expect(erasePersonRetrying(db, { apply: true })).rejects.toThrow(
      /unclassified provider/,
    );
    expect(await snapshot()).toEqual(before);
  });

  it('S2 supersedes a kit proposed by a co-member but approved by the erased person', async () => {
    const kit = await db.agentSendKit.create({
      data: {
        kitId: `approved-kit-${people[1].id}`,
        workspaceId: workspace,
        state: 'APPROVED',
        title: 'Fictional approved kit',
        proposedBy: people[1].key,
        approvedBy: people[0].key,
        approvedAt: new Date(),
        templateSha256: 'fictional',
        bodyTemplate: 'Example',
        placeholderRules: {},
        optionalLines: [],
        subjects: ['Example'],
        recipients: ['third-party@example.com'],
        recipientHashes: [personHash('third-party@example.com')],
        fromAddress: 'mailbox@example.com',
        capPerDay: 1,
        expiresAt: future,
      },
    });
    const message = {
      fromAddress: 'mailbox@example.com',
      toAddress: 'third-party@example.com',
      toAddresses: ['third-party@example.com'],
      ccAddresses: [],
      bccAddresses: [],
      subject: 'Example',
      body: 'Example',
      attachments: [],
    };
    const guard = async () =>
      agentSendKitRefusalReason({
        message,
        kit: (await db.agentSendKit.findUniqueOrThrow({
          where: { kitId: kit.kitId },
        })) as unknown as AgentSendKitRecord,
        sentToday: 0,
      });
    expect(await guard()).not.toBe('kit_superseded');
    await erasePersonRetrying(db, { apply: true });
    expect(await db.agentSendKit.findUniqueOrThrow({ where: { kitId: kit.kitId } })).toMatchObject({
      state: 'SUPERSEDED',
      approvedBy: null,
      proposedBy: people[1].key,
    });
    expect(await guard()).toBe('kit_superseded');
  });

  it('S3 scrubs the contact cache and reports each KEPT consent table with a count', async () => {
    const plan = await erasePersonRetrying(db);
    await erasePersonRetrying(db, { apply: true });
    const contacts = await db.mailContact.findMany({ where: { workspaceId: workspace } });
    expect(contacts.map((row) => row.email.toLowerCase())).toEqual([people[1].email]);
    for (const table of ['recipient_opt_outs', 'suppressed_recipients', 'unsubscribe_tokens'])
      expect(plan.kept).toContainEqual({
        tables: [table],
        action: 'KEPT',
        reason: expect.any(String),
        count: 1,
      });
    // Kept on purpose: the send guard still blocks mail to the erased address.
    expect(await db.recipientOptOut.count({ where: { email: people[0].email } })).toBe(1);
    expect(await db.suppressedRecipient.count({ where: { email: people[0].email } })).toBe(1);
  });

  // S4: a trigger silently reverts ONE effect of a compound rule on ONE row; the
  // pre-update match still disappears, so only the captured final state catches it.
  it.each([
    ['mailbox_accounts', 'ownerKind', 'id', () => people[0].mailbox],
    ['sms_accounts', 'ownerKind', 'phoneNumber', () => '+15555550101'],
    ['invitations', 'status', 'tokenHash', () => `invitation-${people[0].id}`],
    ['agent_send_kits', 'state', 'kitId', () => `recipient-kit-${people[1].id}`],
    ['mail_rules', 'enabled', 'createdBy', () => people[0].id],
  ])('S4 read-back catches a reverted %s.%s and rolls back', async (table, column, key, target) => {
    await db.agentSendKit.create({
      data: {
        kitId: `recipient-kit-${people[1].id}`,
        workspaceId: workspace,
        state: 'PROPOSED',
        title: 'Fictional kit naming the erased person only as recipient',
        proposedBy: people[1].key,
        templateSha256: 'fictional',
        bodyTemplate: 'Example',
        placeholderRules: {},
        optionalLines: [],
        subjects: ['Example'],
        recipients: [people[0].email],
        recipientHashes: [personHash(people[0].email)],
        fromAddress: 'mailbox@example.com',
        capPerDay: 1,
        expiresAt: future,
      },
    });
    await db.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION eo_erase_test_retain() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD."${key}"::text = '${target()}' THEN NEW."${column}" := OLD."${column}"; END IF; RETURN NEW; END $$`,
    );
    await db.$executeRawUnsafe(
      `CREATE TRIGGER eo_erase_test_retain BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION eo_erase_test_retain()`,
    );
    const before = await snapshot();
    await expect(erasePersonRetrying(db, { apply: true })).rejects.toThrow(
      new RegExp(`Read-back failed for ${table}\\.`),
    );
    expect(await snapshot()).toEqual(before);
  });

  it('S5 states the James-store boundary in the output and never imports a mail-store client', async () => {
    const plan = await erasePersonRetrying(db);
    expect(plan.kept).toContainEqual({
      tables: ['Apache James mail store (outside the database)'],
      action: 'NOT READ, NOT REMOVED',
      reason: expect.stringContaining('James store content'),
      mailboxes: [people[0].mailbox],
    });
    // The command must stay a database-only operation: no engine, HTTP or IMAP client.
    for (const file of readdirSync(__dirname).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.spec.ts'),
    )) {
      const source = readFileSync(join(__dirname, file), 'utf8');
      expect({
        file,
        imports: source.match(/(?:\bfrom|\bimport|\brequire\()\s*['"][^'"]+['"]/g) ?? [],
      }).toEqual({
        file,
        imports: expect.not.arrayContaining([
          expect.stringMatching(/mail-engine|james|imap|mail-provider|fetch|http|axios/i),
        ]),
      });
    }
  });

  // O1: every reader of agent_action_events, run against the real ledger row.
  // An unrestricted caller (no membership) sees every workspace event.
  it('O1 every agent_action_events reader tolerates or hides the person-erasure ledger', async () => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    const prisma = new PrismaService();
    try {
      const controls = new AgentControlsService(prisma);
      const email = new EmailService(prisma, {} as never, {} as never, {} as never);
      const sent = async () => [
        (await controls.getMetrics(workspace, null)).sent,
        // A governed member takes the scoped metrics path (findMany on SENT kinds).
        (await controls.getMetrics(workspace, people[1].key)).sent,
      ];
      const sentBefore = await sent();
      await erasePersonRetrying(db, { apply: true });
      const ledgerId = `person-erasure-v1:${personHash(people[0].id)}`;
      expect(await db.agentActionEvent.count({ where: { id: ledgerId } })).toBe(1);
      // 1. Activity feed (agent-controls listActivity -> AgentActivityFeed renders detail raw).
      const activity = await controls.listActivity(workspace, null, 200);
      expect(activity.length).toBeGreaterThan(0);
      expect(activity.filter((row) => row.id === ledgerId)).toEqual([]);
      expect(JSON.stringify(activity)).not.toContain('person-erasure-v1');
      // 2 and 3. Metrics: count and scoped findMany read SENT kinds only.
      expect(await sent()).toEqual(sentBefore);
      // 4. Auto-sent audit feed reads AUTONOMOUS_SEND only.
      expect(
        (await email.listAutoSentFeed(workspace, null, 200)).filter((row) => row.id === ledgerId),
      ).toEqual([]);
    } finally {
      await prisma.systemClient.$disconnect();
      await prisma.$disconnect();
    }
  });
});
