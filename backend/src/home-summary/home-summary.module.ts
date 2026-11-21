import { Module } from '@nestjs/common';
import { HomeSummaryController } from './home-summary.controller';
import { HomeSummaryService } from './home-summary.service';
import { HomeCallerGuard } from './home-caller.guard';

/**
 * The read-only Home summary surface (HOME SUMMARY CONTRACT v1). Feature-flagged
 * OFF by default (HOME_SUMMARY_ENABLED); when off the route 404s before auth.
 */
@Module({
  controllers: [HomeSummaryController],
  providers: [HomeSummaryService, HomeCallerGuard],
})
export class HomeSummaryModule {}
