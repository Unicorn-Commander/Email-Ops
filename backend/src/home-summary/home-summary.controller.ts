import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { Request } from 'express';
import { HomeCaller, HomeCallerGuard } from './home-caller.guard';
import { HomeSummaryResponse, HomeSummaryService } from './home-summary.service';

/**
 * GET /home-summary — the read-only Home summary the Ops-Center Home reads.
 * Mounted under the app's global prefix, so the live path is
 * /api/v1/home-summary. GET only, read only; the only side effect is one audit
 * log line. The caller guard (NOT the app's user-resolving JWT guard) verifies
 * the ops-center-home service token and resolves no user; the person is
 * resolved from the `email` query param by the service.
 */
@Controller('home-summary')
@UseGuards(HomeCallerGuard)
export class HomeSummaryController {
  constructor(private readonly service: HomeSummaryService) {}

  @Get()
  home(
    @Query() query: Record<string, string>,
    @Req() req: Request & { homeCaller?: HomeCaller },
  ): Promise<HomeSummaryResponse> {
    return this.service.summary({
      workspace: query.workspace,
      email: query.email,
      callerAzp: req.homeCaller?.azp ?? '',
    });
  }
}
