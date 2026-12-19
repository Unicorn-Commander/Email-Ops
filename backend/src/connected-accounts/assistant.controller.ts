import { BadRequestException, Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { WorkspaceRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceMembershipGuard } from '../common/workspace/workspace-membership.guard';
import { RequireWorkspaceRole } from '../common/workspace/workspace-role-floor.decorator';
import { ConnectedAccountsEnginePort } from './connected-accounts.port';

const MAX_CONTEXT_BYTES = 32 * 1024; // 32 KB serialized cap on the context blob

export class AssistantChatBody {
  @IsOptional()
  @IsString()
  @MaxLength(8000)
  message?: string;

  /**
   * A light, caller-supplied context digest (current mailbox, folder, unread
   * count, a few visible thread subjects). Forwarded verbatim to the engine so
   * the model can ground its answer in what the operator is looking at. The
   * frontend never sends message bodies — subjects/snippets only.
   * Capped at 32 KB serialized (size-cap sweep).
   */
  @IsOptional()
  @IsObject()
  context?: Record<string, unknown>;
}

/** 400 (never 500) for a context over the serialized cap, before any engine call. */
export function assertContextSize(context: Record<string, unknown> | undefined): void {
  if (context == null) return;
  const size = Buffer.byteLength(JSON.stringify(context), 'utf8');
  if (size > MAX_CONTEXT_BYTES) {
    throw new BadRequestException(`context exceeds ${MAX_CONTEXT_BYTES / 1024} KB serialized`);
  }
}

/**
 * The conversational agent surface for the Email-Ops cockpit. A thin proxy to
 * the Cleaner Engine's LLM chat endpoint (which fronts the LiteLLM gateway) so
 * the operator can ask about their inbox and get agentic help.
 *
 * EO-CHAT-FIX-1: every turn spends inference compute, so a signed-in identity
 * alone is not enough. The route sits behind the same WorkspaceMembershipGuard
 * as its workspace-scoped twin (assistant-stream.controller.ts). The guard
 * resolves the workspace by its usual precedence (X-Workspace-Id header, then
 * the workspace claim / bootstrap default), fails closed for a caller with no
 * active membership, and the MEMBER floor refuses a VIEWER before the handler
 * (and the engine) is ever reached.
 */
@ApiTags('assistant')
@ApiBearerAuth()
@Controller('assistant')
@UseGuards(JwtAuthGuard, WorkspaceMembershipGuard)
export class AssistantController {
  constructor(private readonly engine: ConnectedAccountsEnginePort) {}

  @Post('chat')
  @RequireWorkspaceRole(WorkspaceRole.MEMBER)
  @HttpCode(200)
  @ApiOperation({ summary: 'Send a message to the Email-Ops assistant and get a reply.' })
  @ApiResponse({ status: 200, description: 'The assistant reply, or an unavailable note.' })
  async chat(@Body() body: AssistantChatBody) {
    const message = (body?.message ?? '').trim();
    if (!message) {
      return { ok: false, response: 'Ask me something about your inbox.' };
    }

    const context = body?.context && typeof body.context === 'object' ? body.context : {};
    assertContextSize(context);

    const reply = await this.engine.chat(message, context);
    if (reply == null || reply.startsWith('ai_unavailable')) {
      return {
        ok: false,
        response:
          'The assistant is offline right now — the inference engine is unavailable. Try again shortly.',
      };
    }

    return { ok: true, response: reply };
  }
}
