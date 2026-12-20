import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsISO8601,
  IsIn,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { User, WorkspaceRole } from '@prisma/client';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { RequireWorkspaceRole } from '../common/workspace/workspace-role-floor.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ResolvedWorkspace } from '../common/workspace/resolved-workspace.decorator';
import { ucUidOf, WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { CalendarService } from './calendar.service';
import { HumanSessionOnly } from '../common/decorators/human-session-only.decorator';

class CalendarMailboxQuery {
  @IsOptional() @IsString() mailbox_id?: string;
}

class CalendarRangeQuery extends CalendarMailboxQuery {
  @IsString() calendar_id!: string;
  @IsISO8601() start!: string;
  @IsISO8601() end!: string;
  @IsOptional() @IsString() timezone?: string;
}

class CalendarEventDto {
  @IsOptional() @IsString() mailbox_id?: string;
  @IsString() calendar_id!: string;
  @IsString() @MaxLength(500) summary!: string;
  @IsString() start!: string;
  @IsString() end!: string;
  @IsOptional() @IsBoolean() all_day?: boolean;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsString() @MaxLength(100000) description?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) location?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) recurrence_rule?: string | null;
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(320, { each: true })
  attendees?: string[];
  @IsOptional() @IsString() @MaxLength(320) organizer?: string | null;
  @IsOptional() @IsString() @MaxLength(40) status?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) url?: string | null;
  @IsOptional() @IsString() uid?: string;
  @IsOptional() @IsString() request_id?: string;
}

class CalendarUpdateDto extends CalendarEventDto {
  @IsOptional() @IsString() etag?: string | null;
}

class CalendarDeleteQuery extends CalendarMailboxQuery {
  @IsString() calendar_id!: string;
  @IsOptional() @IsString() etag?: string;
  @IsOptional() @IsString() request_id?: string;
}

class FreeTimeQuery extends CalendarRangeQuery {
  @IsInt() @Min(5) @Max(1440) duration_minutes!: number;
  @IsOptional() @IsString() workday_start?: string;
  @IsOptional() @IsString() workday_end?: string;
  @IsOptional() @IsInt() @Min(1) @Max(20) limit?: number;
}

class CorePageQuery {
  @IsOptional() @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @IsString() cursor?: string;
}

class EnrollmentSessionDto {
  @IsString() label!: string;
  @IsIn(['apple', 'android', 'other']) platform!: 'apple' | 'android' | 'other';
}

class FeedLinkDto {
  @IsString() label!: string;
  @IsArray() @IsString({ each: true }) calendar_ids!: string[];
  @IsIn(['full', 'busy']) mode!: 'full' | 'busy';
  @IsOptional() @IsISO8601() expires_at?: string;
}

class CalendarMetadataDto {
  @IsString() display_name!: string;
  @IsString() timezone!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() color?: string | null;
  @IsOptional() @IsString() owner_account_id?: string;
}

class CalendarMetadataPatchDto {
  @IsOptional() @IsString() display_name?: string;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() color?: string | null;
}

class DefaultCalendarDto {
  @IsString() calendar_id!: string;
}

function personUid(user: User, request: Request): string | null {
  const actor = request.user as
    | (User & { __patAuth?: unknown; __isFederationActor?: boolean })
    | undefined;
  if (!actor || actor.__patAuth || actor.__isFederationActor) {
    throw new ForbiddenException('A human login is required for calendar household management.');
  }
  return ucUidOf(user as WithWorkspaceClaim);
}

@ApiTags('calendar')
@ApiBearerAuth()
@Controller('workspaces/:workspaceId/calendar')
@UseGuards(JwtAuthGuard, WorkspaceMembershipGuard)
export class CalendarController {
  constructor(private readonly calendar: CalendarService) {}

  @Get('account')
  async getAccount(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return this.calendar.getAccount(workspaceId, personUid(user, request), request);
  }

  @HumanSessionOnly()
  @Put('account/default-calendar')
  async setDefaultCalendar(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Body() body: DefaultCalendarDto,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.setDefaultCalendar(
      workspaceId,
      personUid(user, request),
      body.calendar_id,
      request,
      requestId,
    );
  }

  @Get('enrollment-sessions')
  async listEnrollmentSessions(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Query() page: CorePageQuery,
  ) {
    return this.calendar.listEnrollmentSessions(
      workspaceId,
      personUid(user, request),
      request,
      page,
    );
  }

  @HumanSessionOnly()
  @Post('enrollment-sessions')
  async createEnrollmentSession(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Body() body: EnrollmentSessionDto,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.createEnrollmentSession(
      workspaceId,
      personUid(user, request),
      request,
      body,
      requestId,
    );
  }

  @HumanSessionOnly()
  @Post('enrollment-sessions/:sessionId/approve')
  async approveEnrollmentSession(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('sessionId') sessionId: string,
    @Headers('if-match') etag: string,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.approveEnrollmentSession(
      workspaceId,
      personUid(user, request),
      request,
      sessionId,
      etag,
      requestId,
    );
  }

  @HumanSessionOnly()
  @Delete('enrollment-sessions/:sessionId')
  async revokeEnrollmentSession(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('sessionId') sessionId: string,
    @Headers('if-match') etag: string,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.revokeEnrollmentSession(
      workspaceId,
      personUid(user, request),
      request,
      sessionId,
      etag,
      requestId,
    );
  }

  @Get('feed-links')
  async listFeedLinks(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Query() page: CorePageQuery,
  ) {
    return this.calendar.calendarFeed(workspaceId, personUid(user, request), request, page);
  }

  @HumanSessionOnly()
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Post('feed-links')
  async issueFeedLink(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Body() body: FeedLinkDto,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.issueFeedLink(
      workspaceId,
      personUid(user, request),
      request,
      body,
      requestId,
    );
  }

  @HumanSessionOnly()
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Post('feed-links/:feedId/rotate')
  async rotateFeedLink(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('feedId') feedId: string,
    @Headers('if-match') etag: string,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.rotateFeedLink(
      workspaceId,
      personUid(user, request),
      request,
      feedId,
      etag,
      requestId,
    );
  }

  @HumanSessionOnly()
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Delete('feed-links/:feedId')
  async revokeFeedLink(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('feedId') feedId: string,
    @Headers('if-match') etag: string,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.revokeFeedLink(
      workspaceId,
      personUid(user, request),
      request,
      feedId,
      etag,
      requestId,
    );
  }

  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Post('calendars')
  async createCalendar(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Body() body: CalendarMetadataDto,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.createCalendar(
      workspaceId,
      personUid(user, request),
      request,
      body,
      requestId,
    );
  }

  @Get('calendars/:calendarId')
  async getCalendar(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('calendarId') calendarId: string,
  ) {
    return this.calendar.getCalendar(workspaceId, personUid(user, request), request, calendarId);
  }

  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Patch('calendars/:calendarId')
  async updateCalendar(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('calendarId') calendarId: string,
    @Body() body: CalendarMetadataPatchDto,
    @Headers('if-match') etag: string,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.updateCalendar(
      workspaceId,
      personUid(user, request),
      request,
      calendarId,
      body,
      etag,
      requestId,
    );
  }

  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Delete('calendars/:calendarId')
  async deleteCalendar(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('calendarId') calendarId: string,
    @Headers('if-match') etag: string,
    @Headers('idempotency-key') requestId?: string,
  ) {
    return this.calendar.deleteCalendar(
      workspaceId,
      personUid(user, request),
      request,
      calendarId,
      etag,
      requestId,
    );
  }

  @Get('calendars')
  async listCalendars(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query() query: CalendarMailboxQuery,
    @Req() request: Request,
  ) {
    const items = await this.calendar.listCalendars(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      query.mailbox_id ?? '',
      request,
    );
    return { items, count: items.length };
  }

  @Get('events')
  async listEvents(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query() query: CalendarRangeQuery,
    @Req() request: Request,
  ) {
    const items = await this.calendar.listEvents(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      { ...query, mailbox_id: query.mailbox_id ?? '' },
      request,
    );
    return { items, count: items.length };
  }

  @Get('free-busy')
  async freeBusy(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query() query: CalendarRangeQuery,
    @Req() request: Request,
  ) {
    return this.calendar.freeBusy(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      { ...query, mailbox_id: query.mailbox_id ?? '' },
      request,
    );
  }

  @Get('find-free-time')
  async findFreeTime(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Query() query: FreeTimeQuery,
    @Req() request: Request,
  ) {
    return this.calendar.findFreeTime(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      { ...query, mailbox_id: query.mailbox_id ?? '' },
      request,
    );
  }

  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Post('events')
  async createEvent(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Body() body: CalendarEventDto,
    @Req() request: Request,
  ) {
    return this.calendar.createEvent(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      { ...body, mailbox_id: body.mailbox_id ?? '' },
      request,
    );
  }

  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Patch('events/:eventId')
  async updateEvent(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('eventId') eventId: string,
    @Body() body: CalendarUpdateDto,
    @Req() request: Request,
  ) {
    return this.calendar.updateEvent(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      {
        ...body,
        mailbox_id: body.mailbox_id ?? '',
        event_id: decodeURIComponent(eventId),
      },
      request,
    );
  }

  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Delete('events/:eventId')
  async deleteEvent(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Param('eventId') eventId: string,
    @Query() query: CalendarDeleteQuery,
    @Req() request: Request,
  ) {
    return this.calendar.deleteEvent(
      workspaceId,
      ucUidOf(user as WithWorkspaceClaim),
      {
        mailbox_id: query.mailbox_id ?? '',
        calendar_id: query.calendar_id,
        event_id: decodeURIComponent(eventId),
        etag: query.etag,
        request_id: query.request_id,
      },
      request,
    );
  }
}
