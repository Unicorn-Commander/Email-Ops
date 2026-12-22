import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { WorkspaceModule } from '../common/workspace/workspace.module';
import { ProvisioningPolicyController } from './provisioning-policy.controller';
import { ProvisioningPolicyService } from './provisioning-policy.service';
import { MemberAddService } from './member-add.service';
import { MemberRemovalModule } from './member-removal.module';
import { WorkspaceProvisioningController } from './workspace-provisioning.controller';
import {
  OpsCenterServiceJwtGuard,
  ProvisioningEnabledGuard,
  ProvisioningJtiStore,
} from './workspace-provisioning.auth';
import { WorkspaceProvisioningService } from './workspace-provisioning.service';

/**
 * The provisioning RBAC surface: the per-workspace policy + the gate other write
 * surfaces (agents, mailboxes) call to authorize a provisioning action. Exports
 * ProvisioningPolicyService so AgentsModule / MailboxAccountsModule can gate.
 * PrismaService is global.
 */
@Module({
  imports: [AuthModule, WorkspaceModule, MemberRemovalModule],
  controllers: [ProvisioningPolicyController, WorkspaceProvisioningController],
  providers: [
    ProvisioningPolicyService,
    WorkspaceProvisioningService,
    MemberAddService,
    ProvisioningEnabledGuard,
    OpsCenterServiceJwtGuard,
    ProvisioningJtiStore,
  ],
  exports: [ProvisioningPolicyService],
})
export class ProvisioningModule {}
