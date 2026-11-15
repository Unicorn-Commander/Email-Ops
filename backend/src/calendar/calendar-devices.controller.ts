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
import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { User } from '@prisma/client';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ResolvedWorkspace } from '../common/workspace/resolved-workspace.decorator';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { ucUidOf, WithWorkspaceClaim } from '../common/workspace/workspace.util';
import { CalendarDevicesService } from './calendar-devices.service';
import { CalendarCorePersonOnlyError, CalendarService } from './calendar.service';

class CalendarDeviceCreateDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(320) mailboxId?: string;
  @IsString() @MinLength(1) @MaxLength(64) @Matches(/^[\x20-\x7e]+$/) label!: string;
}

class CalendarDeviceListQuery {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(320) mailboxId?: string;
}

function legacyMailboxId(value?: string): string {
  if (!value) throw new BadRequestException('mailboxId is required.');
  return value;
}

function assertCorePersonRequest(request: Request): void {
  const user = request.user as (User & { __isFederationActor?: boolean }) | undefined;
  if (user?.__isFederationActor) throw new CalendarCorePersonOnlyError();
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
  ) {}

  @Get()
  @Throttle({ short: { ttl: 60_000, limit: 30 }, long: { ttl: 3_600_000, limit: 300 } })
  async list(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Query() query: CalendarDeviceListQuery,
  ) {
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    if ((await this.calendar.calendarBackend(workspaceId, ucUid)) === 'core') {
      assertCorePersonRequest(request);
      return this.calendar.deviceStatus(workspaceId, ucUid, request);
    }
    assertHumanRequest(request);
    const items = await this.devices.list(workspaceId, ucUid, legacyMailboxId(query.mailboxId));
    return { items, count: items.length };
  }

  @Post()
  @Throttle({ short: { ttl: 60_000, limit: 5 }, long: { ttl: 3_600_000, limit: 30 } })
  async create(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Body() body: CalendarDeviceCreateDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    if ((await this.calendar.calendarBackend(workspaceId, ucUid)) === 'core') {
      assertCorePersonRequest(request);
      return this.calendar.enrollDevice(
        workspaceId,
        ucUid,
        { label: body.label },
        request,
        idempotencyKey,
      );
    }
    assertHumanRequest(request);
    return this.devices.create(
      workspaceId,
      ucUid,
      user.id,
      { mailboxId: legacyMailboxId(body.mailboxId), label: body.label },
      idempotencyKey,
    );
  }

  @Delete(':id')
  @Throttle({ short: { ttl: 60_000, limit: 5 }, long: { ttl: 3_600_000, limit: 30 } })
  async revoke(
    @ResolvedWorkspace() workspaceId: string,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Param('id') id: string,
  ) {
    const ucUid = ucUidOf(user as WithWorkspaceClaim);
    if ((await this.calendar.calendarBackend(workspaceId, ucUid)) === 'core') {
      assertCorePersonRequest(request);
      return this.calendar.revokeDevice(workspaceId, ucUid, decodeURIComponent(id), request);
    }
    assertHumanRequest(request);
    return this.devices.revoke(workspaceId, ucUid, decodeURIComponent(id));
  }
}
