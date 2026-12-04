import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import {
  credentialTracker,
  ipTracker,
  ProfiledThrottlerGuard,
  throttleIpLimit,
  throttleProfile,
} from './auth/identity-throttle';

import { PrismaModule } from './prisma/prisma.module';
import { WorkspaceModule } from './common/workspace/workspace.module';
import { AuthModule } from './auth/auth.module';
import { OAuthDiscoveryModule } from './auth/oauth-discovery/oauth-discovery.module';
import { HealthModule } from './health/health.module';
import { WorkerHeartbeatsModule } from './health/worker-heartbeats';
import { StalwartModule } from './stalwart/stalwart.module';
import { EmailModule } from './email/email.module';
import { SmsModule } from './sms/sms.module';
import { McpModule } from './mcp/mcp.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { AgentInboxModule } from './agent-inbox/agent-inbox.module';
import { AssistantStreamModule } from './assistant/assistant-stream.module';
import { AgentsModule } from './agents/agents.module';
import { EmailHealthModule } from './email-health/email-health.module';
import { AgentControlsModule } from './agent-controls/agent-controls.module';
import { ProvisioningModule } from './provisioning/provisioning.module';
import { ProvisioningRequestsModule } from './provisioning/provisioning-requests.module';
import { MailboxAccountsModule } from './mailbox-accounts/mailbox-accounts.module';
import { MailModule } from './mail/mail.module';
import { MailTriageModule } from './mail-triage/mail-triage.module';
import { InboundModule } from './inbound/inbound.module';
import { AgentReplyModule } from './agent-reply/agent-reply.module';
import { SpacesModule } from './spaces/spaces.module';
import { WorkspacesModule } from './workspaces/workspaces.module';
import { UiCommandsModule } from './ui-commands/ui-commands.module';
import { AgentViewModule } from './agent-view/agent-view.module';
import { SchedulingModule } from './scheduling/scheduling.module';
import { MailRulesModule } from './mail-rules/mail-rules.module';
import { TrustedCorrespondentsModule } from './trusted-correspondents/trusted-correspondents.module';
import { NotifyModule } from './notify/notify.module';
import { CalendarModule } from './calendar/calendar.module';
import { UnsubscribeModule } from './unsubscribe/unsubscribe.module';
import { HomeSummaryModule } from './home-summary/home-summary.module';
import { DefaultDenyGuard } from './auth/guards/default-deny.guard';
import { MailboxPrincipalInterceptor } from './common/mailbox/mailbox-principal';

@Module({
  imports: [
    // Configuration — global, sourced from .env.
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),

    // Rate limiting. Browser sessions get their own env-configured profile;
    // PAT/MCP/anonymous callers retain the strict credential profile. short/long
    // are per credential (JWT/PAT digest or session-cookie digest, else IP), and
    // ip is the per-IP ceiling. SkipThrottle maps must name all three (see
    // SKIP_ALL_THROTTLERS).
    ThrottlerModule.forRoot([
      {
        name: 'short',
        ttl: 60000,
        limit: (context) => throttleProfile(context.switchToHttp().getRequest()).short,
        getTracker: credentialTracker,
      },
      {
        name: 'long',
        ttl: 3600000,
        limit: (context) => throttleProfile(context.switchToHttp().getRequest()).long,
        getTracker: credentialTracker,
      },
      { name: 'ip', ttl: 60000, limit: () => throttleIpLimit(), getTracker: ipTracker },
    ]),

    // Core tenancy + identity.
    PrismaModule,
    WorkspaceModule,
    AuthModule,
    OAuthDiscoveryModule,
    HealthModule,
    WorkerHeartbeatsModule,
    // The mail engine seam (Stalwart IMAP/JMAP + Postmark lane; degrade-clean).
    StalwartModule,
    // The Email-Ops core domain: the SoR + the EmailOpsPort contract + the
    // agent-inbox approval flow.
    EmailModule,
    // The SMS channel (enterprise/shared-line scope; Twilio + in-house roadmap).
    // Additive + dormant without TWILIO_* env; an SMS send reuses the EXACT email
    // governance — autonomy dial, kill switch, agent-inbox queue, audit log.
    SmsModule,
    // Phase 2, Part A: the provider-webhook receiver (Postmark engagement
    // capture). Provider-authed; inert by default (flag + secret gated).
    WebhooksModule,
    // Phase 2, Part B: the agent-inbox REST surface (JWT + membership guarded),
    // delegating to the same EmailService approval flow the MCP tools use.
    AgentInboxModule,
    AssistantStreamModule,
    AgentViewModule,
    // The agent registry surface (the "Agents" view + the autonomy dial): the
    // identity layer behind the approval queue. JWT + membership guarded.
    AgentsModule,
    // The email-steward health surface (engine/mailboxes/queue/agents): a
    // workspace-scoped "how's email?" report, REST + an MCP tool.
    EmailHealthModule,
    // The agent kill switch (Workspace.agentsPaused, enforced in composeEmail) +
    // the agent-mail activity/audit feed.
    AgentControlsModule,
    // The provisioning RBAC control surface (per-workspace policy + the gate the
    // agent/mailbox write surfaces authorize against).
    ProvisioningModule,
    // Mailbox management (human/agent/shared CRUD; policy-gated).
    MailboxAccountsModule,
    // The provisioning approval queue (list/approve/reject; replays an approved
    // request through the canonical apply path). Imported after its dependencies.
    ProvisioningRequestsModule,
    // The human email-client BFF (read your inboxes + compose; degrade-clean).
    MailModule,
    // Mail triage: the app-layer spam/junk seams — folder dispositions
    // (Inbox/Archive/Trash/Spam overlay), the sender block/allow list, and the
    // dormant SpamPort engine seam. Pairs with the mail-engine/migration project.
    MailTriageModule,
    InboundModule,
    // The agent-reply runtime: mail arriving at an AGENT mailbox → an
    // LLM-drafted reply staged into the agent-inbox approval queue (never
    // auto-sends). Dormant unless AGENT_REPLY_RUNTIME_ENABLED.
    AgentReplyModule,
    // Spaces: soft, overlapping groupings of mailboxes + agents (PERSONAL /
    // TEAM views) inside the workspace — the top-bar switcher scopes /mail + the
    // agents view to the active Space. JWT + membership guarded.
    SpacesModule,
    // Multi-org tenancy: create-org, the org switcher, members + per-org RBAC,
    // and the invite → accept flow on top of the Workspace + Membership
    // foundation. Top-level workspaces + invites controllers (org CRUD is not
    // workspace-scoped); RBAC is enforced against the caller's real role.
    WorkspacesModule,
    // The "agent controls the UI" channel: the drain endpoint a cockpit polls +
    // the UiCommandService the MCP ui_* tools enqueue into. Before McpModule so
    // the MCP server can consume UiCommandService.
    UiCommandsModule,
    SchedulingModule,
    MailRulesModule,
    TrustedCorrespondentsModule,
    // Wave 9: approval notifications to Unicorn Stable — the StableNotifierService
    // the compose/cleanup staging paths fire, plus the hourly stale-approval
    // escalation sweep. Dormant unless the notify env is wired.
    NotifyModule,
    CalendarModule,
    UnsubscribeModule,
    // The read-only Home summary the Ops-Center Home reads (GET /api/v1/home-summary).
    // Feature-flagged OFF by default (HOME_SUMMARY_ENABLED); its own caller guard
    // verifies the ops-center-home service token and resolves no app user.
    HomeSummaryModule,
    // MCP last so it can consume the contract + agent-inbox + ui_* tools.
    McpModule,
  ],
  providers: [
    // Rate limiting globally via guard.
    {
      provide: APP_GUARD,
      useClass: ProfiledThrottlerGuard,
    },
    // Default deny: a route with neither an authenticating guard nor an
    // explicit @Public() is refused (see DefaultDenyGuard). Runs after the
    // throttler so an unprotected route cannot be probed without a rate limit.
    {
      provide: APP_GUARD,
      useClass: DefaultDenyGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: MailboxPrincipalInterceptor,
    },
  ],
})
export class AppModule {}
