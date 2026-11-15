import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CalendarBridgeClient } from '../calendar/calendar-bridge.client';
import { MemberRemovalService } from './member-removal.service';

/**
 * The single member-removal function, shared by the control-plane provisioning
 * route and the app's own member screen. CalendarBridgeClient is stateless and
 * config-only, so this module holds its own instance instead of importing the
 * whole CalendarModule (and its controllers). PrismaService is global.
 */
@Module({
  imports: [AuthModule],
  providers: [MemberRemovalService, CalendarBridgeClient],
  exports: [MemberRemovalService],
})
export class MemberRemovalModule {}
