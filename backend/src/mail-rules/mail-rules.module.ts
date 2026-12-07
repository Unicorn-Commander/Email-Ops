import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WorkspaceModule } from '../common/workspace/workspace.module';
import { StalwartModule } from '../stalwart/stalwart.module';
import { MailProviderModule } from '../mail-provider/mail-provider.module';
import { UnsubscribeModule } from '../unsubscribe/unsubscribe.module';
import { MailRulesController } from './mail-rules.controller';
import { MailRulesService } from './mail-rules.service';

/**
 * The inbound RULES ENGINE plane: per-mailbox rule CRUD (the pinned REST
 * surface) + the applicator the InboundWatcherService runs per new message.
 * The pure evaluation library lives beside this module in rule-engine.ts.
 * UnsubscribeModule supplies the ONE suppression lookup the FORWARD_COPY gate
 * reuses (EO-FWD-1); WorkspaceModule (above) supplies the ONE workspace-lock
 * helper (EO-STATE-FU-1).
 */
@Module({
  imports: [AuthModule, WorkspaceModule, StalwartModule, MailProviderModule, UnsubscribeModule],
  controllers: [MailRulesController],
  providers: [MailRulesService],
  exports: [MailRulesService],
})
export class MailRulesModule {}
