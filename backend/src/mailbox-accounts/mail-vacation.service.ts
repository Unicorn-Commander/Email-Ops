import {
  BadGatewayException,
  Injectable,
  Logger,
  NotFoundException,
  NotImplementedException,
} from '@nestjs/common';
import { PrismaService, WorkspaceTxClient } from '../prisma/prisma.service';
import { assertMailboxVisible } from '../common/mailbox/mailbox-scope';
import { StalwartPort } from '../stalwart/stalwart.port';

export const VACATION_UNAVAILABLE_MESSAGE =
  'Out-of-office replies are not available on this mailbox.';
export const VACATION_SYNC_FAILED_MESSAGE =
  'Your out-of-office settings were saved, but the mail server did not accept them, so the ' +
  'auto-reply is NOT active. Please try again.';

export interface MailVacationSettingsView {
  id: string | null;
  mailbox_account_id: string;
  enabled: boolean;
  subject: string;
  body_html: string;
  body_text: string;
  starts_at: string | null;
  ends_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  /** False when this mailbox's engine cannot run an auto-reply at all. */
  available: boolean;
  unavailable_reason: string | null;
  /** Non-null when the stored settings are NOT what the mail engine runs. */
  sync_error: string | null;
}

export interface SaveMailVacationInput {
  enabled: boolean;
  subject: string;
  bodyHtml: string;
  bodyText: string;
  startsAt: Date | null;
  endsAt: Date | null;
}

/** Mailboxes read/sent through a third-party API have no engine auto-reply. */
const EXTERNAL_PROVIDERS = new Set(['gmail', 'microsoft', 'external_imap']);

@Injectable()
export class MailVacationService {
  private readonly logger = new Logger(MailVacationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stalwart: StalwartPort,
  ) {}

  /** Can the engine behind this mailbox run an out-of-office reply? */
  private available(mailbox: { provider: string }): boolean {
    return !EXTERNAL_PROVIDERS.has(mailbox.provider) && this.stalwart.supportsVacation();
  }

  async get(
    workspaceId: string,
    ucUid: string,
    mailboxId: string,
  ): Promise<MailVacationSettingsView | null> {
    return this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const mailbox = await this.assertMailbox(tx, workspaceId, mailboxId, ucUid);
      if (!mailbox) throw new NotFoundException('Mailbox not found in this workspace.');
      const row = await tx.mailVacationSetting.findFirst({
        where: { workspaceId, mailboxAccountId: mailboxId },
      });
      const available = this.available(mailbox);
      if (row) return toView(row, available);
      // No row on a capable engine keeps the old "null = never configured".
      return available ? null : unavailableView(mailboxId);
    });
  }

  /**
   * Save the out-of-office settings AND make the mail engine run them.
   *
   *   engine cannot do it   -> 501, plain message; turning it ON stores nothing
   *                            (turning it OFF is recorded: that IS the truth).
   *   engine sync fails     -> the row is kept as the desired state with
   *                            sync_error set, and the caller gets 502. Never a
   *                            200 for an auto-reply that is not running.
   *   engine accepted       -> sync_error cleared, 200 with the row.
   */
  async upsert(
    workspaceId: string,
    ucUid: string,
    mailboxId: string,
    input: SaveMailVacationInput,
  ): Promise<MailVacationSettingsView> {
    const saved = await this.prisma.withWorkspace(workspaceId, ucUid, async (tx) => {
      const mailbox = await this.assertMailbox(tx, workspaceId, mailboxId, ucUid);
      if (!mailbox) throw new NotFoundException('Mailbox not found in this workspace.');
      const available = this.available(mailbox);
      if (!available && input.enabled) {
        throw new NotImplementedException({
          statusCode: 501,
          error: 'Not Implemented',
          code: 'vacation_unavailable',
          message: VACATION_UNAVAILABLE_MESSAGE,
        });
      }
      const data = {
        enabled: input.enabled,
        subject: input.subject,
        bodyHtml: input.bodyHtml,
        bodyText: input.bodyText,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        // Not confirmed by the engine yet: stamped clean only after the sync.
        syncError: available ? 'pending' : null,
      };
      const row = await tx.mailVacationSetting.upsert({
        where: { workspaceId_mailboxAccountId: { workspaceId, mailboxAccountId: mailboxId } },
        create: { workspaceId, mailboxAccountId: mailboxId, ...data },
        update: data,
      });
      return { mailbox: mailbox.emailAddress, row, available };
    });
    // An engine that cannot auto-reply has nothing to sync: "off" is already true.
    if (!saved.available) return toView(saved.row, false);

    const failure = await this.syncEngine(saved.mailbox, input);
    const row = await this.prisma.withWorkspace(workspaceId, ucUid, (tx) =>
      tx.mailVacationSetting.update({
        where: { id: saved.row.id },
        data: { syncError: failure },
      }),
    );
    const view = toView(row, true);
    if (failure) {
      throw new BadGatewayException({
        statusCode: 502,
        error: 'Bad Gateway',
        code: 'vacation_sync_failed',
        message: VACATION_SYNC_FAILED_MESSAGE,
        settings: view,
      });
    }
    return view;
  }

  /** Null when the engine accepted the settings, else a short plain reason. */
  private async syncEngine(mailbox: string, input: SaveMailVacationInput): Promise<string | null> {
    try {
      const ok = await this.stalwart.setVacation(mailbox, {
        isEnabled: input.enabled,
        subject: input.subject,
        textBody: input.bodyText,
        htmlBody: input.bodyHtml,
        fromDate: input.startsAt ? input.startsAt.toISOString() : null,
        toDate: input.endsAt ? input.endsAt.toISOString() : null,
      });
      if (ok) return null;
      this.logger.warn(`VacationResponse was not accepted by the mail engine for ${mailbox}.`);
      return 'The mail server did not accept the out-of-office settings.';
    } catch (err) {
      this.logger.warn(`VacationResponse sync for ${mailbox} failed: ${(err as Error).message}`);
      return 'The mail server could not be reached to apply the out-of-office settings.';
    }
  }

  private async assertMailbox(
    tx: WorkspaceTxClient,
    workspaceId: string,
    mailboxId: string,
    ucUid: string | null,
  ) {
    const mailbox = await tx.mailboxAccount.findFirst({
      where: { id: mailboxId, workspaceId },
      select: { id: true, emailAddress: true, ownerKind: true, ownerKey: true, provider: true },
    });
    if (mailbox) await assertMailboxVisible(tx, workspaceId, ucUid, mailbox);
    return mailbox;
  }
}

function unavailableView(mailboxId: string): MailVacationSettingsView {
  return {
    id: null,
    mailbox_account_id: mailboxId,
    enabled: false,
    subject: '',
    body_html: '',
    body_text: '',
    starts_at: null,
    ends_at: null,
    created_at: null,
    updated_at: null,
    available: false,
    unavailable_reason: VACATION_UNAVAILABLE_MESSAGE,
    sync_error: null,
  };
}

function toView(
  row: {
    id: string;
    mailboxAccountId: string;
    enabled: boolean;
    subject: string;
    bodyHtml: string;
    bodyText: string;
    startsAt: Date | null;
    endsAt: Date | null;
    syncError?: string | null;
    createdAt: Date;
    updatedAt: Date;
  },
  available: boolean,
): MailVacationSettingsView {
  return {
    id: row.id,
    mailbox_account_id: row.mailboxAccountId,
    // A row saved before this fix can say enabled on an engine that never ran
    // it. Report what is true: nothing is auto-replying on this mailbox.
    enabled: available ? row.enabled : false,
    subject: row.subject,
    body_html: row.bodyHtml,
    body_text: row.bodyText,
    starts_at: row.startsAt ? row.startsAt.toISOString() : null,
    ends_at: row.endsAt ? row.endsAt.toISOString() : null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    available,
    unavailable_reason: available ? null : VACATION_UNAVAILABLE_MESSAGE,
    sync_error: available
      ? row.syncError === 'pending'
        ? 'The out-of-office settings were not confirmed by the mail server.'
        : (row.syncError ?? null)
      : null,
  };
}
