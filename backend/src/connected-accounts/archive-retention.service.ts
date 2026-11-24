import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CleanupBatchState } from '@prisma/client';
import { BUSINESS_TIME_ZONE } from '../common/business-time';
import { PrismaService } from '../prisma/prisma.service';
import { ArchiveStorageService } from './archive-storage.service';

@Injectable()
export class ArchiveRetentionService {
  private readonly logger = new Logger(ArchiveRetentionService.name);
  // PER-PROCESS latch only (EO167-F-12): stops this process overlapping a slow
  // sweep with its own next tick. Two backend processes can still both run the
  // 3 AM sweep; each row mutation below is idempotent, so that is a duplicate
  // scan, not a double delete.
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ArchiveStorageService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { timeZone: BUSINESS_TIME_ZONE })
  async sweepExpiredArchives(): Promise<void> {
    if (this.running) return; // never overlap a slow sweep with the next tick
    this.running = true;
    try {
      await this.runSweep();
    } finally {
      this.running = false;
    }
  }

  private async runSweep(): Promise<void> {
    const now = new Date();
    // Cross-workspace maintenance scan: intentionally uses the documented
    // ADMIN_DATABASE_URL / BYPASSRLS system connection. Every per-row mutation
    // remains fenced through withWorkspace(row.workspaceId, ...).
    const rows = await this.prisma.systemClient.cleanupBatch.findMany({
      where: {
        archiveKey: { not: null },
        archiveRetained: false,
        archiveExpiresAt: { lt: now },
      },
      take: 100,
      orderBy: { archiveExpiresAt: 'asc' },
    });

    for (const row of rows) {
      if (!row.archiveBucket || !row.archiveKey) continue;
      try {
        await this.storage.deleteObject(row.archiveBucket, row.archiveKey);
        await this.prisma.withWorkspace(row.workspaceId, 'archive-retention', async (tx) => {
          await tx.cleanupBatch.update({
            where: { id: row.id },
            data: {
              archiveKey: null,
              archiveBucket: null,
              archiveBytes: null,
              archiveSha256: null,
              archiveExpiresAt: null,
              backupRef: null,
              backupVerified: false,
              state: row.state === CleanupBatchState.COMPLETED ? row.state : row.state,
            },
          });
        });
        this.logger.log(`Expired cleanup archive batch=${row.id} workspace=${row.workspaceId}`);
      } catch (err) {
        this.logger.warn(
          `Failed expiring cleanup archive batch=${row.id}: ${(err as Error).message}`,
        );
      }
    }
  }
}
