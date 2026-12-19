import {
  Body,
  BadRequestException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Allow, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { User, WorkspaceRole } from '@prisma/client';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ResolvedWorkspace } from '../common/workspace/resolved-workspace.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { RequireWorkspaceRole } from '../common/workspace/workspace-role-floor.decorator';
import { ucUidOf, WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { CalendarDevicesService } from './calendar-devices.service';
import { CalendarService } from './calendar.service';
import { CalendarCoreClient } from './core.client';
import { HumanSessionOnly } from '../common/decorators/human-session-only.decorator';

class CalendarDeviceCreateDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(320) mailboxId?: string;
  @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[\x20-\x7e]+$/) label!: string;
}

class CalendarDeviceListQuery {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(320) mailboxId?: string;
  // Parsed only for core workspaces. Legacy device listings ignore paging.
  @Allow() cursor?: unknown;
  @Allow() limit?: unknown;
}

function corePage(query: CalendarDeviceListQuery): { limit?: number; cursor?: string } {
  const { cursor, limit } = query;
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 2048)) {
    throw new BadRequestException('Invalid cursor.');
  }
  if (
    limit !== undefined &&
    (typeof limit !== 'string' || !/^[1-9]\d*$/.test(limit) || Number(limit) > 500)
  ) {
    throw new BadRequestException('Invalid limit.');
  }
  return { cursor, limit: limit === undefined ? undefined : Number(limit) };
}

function legacyMailboxId(value?: string): string {
  if (!value) throw new BadRequestException('mailboxId is required.');
  return value;
}

function assertHumanRequest(request: Request): void {
  const user = request.user as
    | (User & { __patAuth?: unknown; __isFederationActor?: boolean })
    | undefined;
  if (!user || user.__patAuth || user.__isFederationActor) {
    throw new ForbiddenException('A human login is required to manage calendar device keys.');
  }
}

@ApiTags('calendar')
@ApiBearerAuth()
@Controller('workspaces/:workspaceId/calendar/devices')
@UseGuards(JwtAuthGuard, WorkspaceMembershipGuard)
export class CalendarDevicesController {
  constructor(
    private readonly devices: CalendarDevicesService,
    private readonly calendar: CalendarService,
    private readonly core: CalendarCoreClient,
  ) {}

  @Get()
  @Throttle({ short: { ttl: 60_000, limit: 30 }, long: { ttl: 3_600_000, limit: 300 } })
  async list(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Query() query: CalendarDeviceListQuery,
  ) {
    assertHumanRequest(request);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    if ((await this.calendar.calendarBackend(workspaceId, ucUid)) === 'core') {
      return this.core.deviceStatus(request, workspaceId, corePage(query));
    }
    const items = await this.devices.list(workspaceId, ucUid, legacyMailboxId(query.mailboxId));
    return { items, count: items.length };
  }

  @HumanSessionOnly()
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Post()
  @Throttle({ short: { ttl: 60_000, limit: 5 }, long: { ttl: 3_600_000, limit: 30 } })
  async create(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Body() body: CalendarDeviceCreateDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    assertHumanRequest(request);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    if ((await this.calendar.calendarBackend(workspaceId, ucUid)) === 'core') {
      return this.calendar.enrollDevice(
        workspaceId,
        ucUid,
        { label: body.label },
        request,
        idempotencyKey,
      );
    }
    return this.devices.create(
      workspaceId,
      ucUid,
      user.id,
      { mailboxId: legacyMailboxId(body.mailboxId), label: body.label },
      idempotencyKey,
    );
  }

  @HumanSessionOnly()
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @Delete(':id')
  @Throttle({ short: { ttl: 60_000, limit: 5 }, long: { ttl: 3_600_000, limit: 30 } })
  async revoke(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('id') id: string,
  ) {
    assertHumanRequest(request);
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    if ((await this.calendar.calendarBackend(workspaceId, ucUid)) === 'core') {
      return this.calendar.revokeDevice(workspaceId, ucUid, decodeURIComponent(id), request);
    }
    return this.devices.revoke(workspaceId, ucUid, decodeURIComponent(id));
  }
}
