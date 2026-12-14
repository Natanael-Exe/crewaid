import { Inject, Injectable } from '@nestjs/common';
import type { Json } from '@crewaid/shared';
import { trackWorkerTask } from '../common/worker-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ToolApprovalHub } from './policy/approval-hub.js';
import { TanStackTurns } from './tanstack-turns.js';

/**
 * The operator's controls over a bot's work that are not a chat request:
 * Stop, an approval answered over the socket, and what is waiting now.
 *
 * A TanStack run's own approvals are answered through `POST /bots/:id/chat`,
 * which records the decision before anything acts on it. What the
 * hub still waits on here is a scheduled skill's question.
 */
@Injectable()
export class TurnControlService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ToolApprovalHub) private readonly approvalHub: ToolApprovalHub,
    @Inject(TanStackTurns) private readonly tanstack: TanStackTurns,
  ) {}

  /**
   * The Stop: the bot's run, any question a scheduled skill is waiting on, and
   * the one-shot follow-ups the bot set for itself (D-249).
   *
   * Follow-ups are the bot's own timers: nothing else lists them, and a bot
   * that schedules its next follow-up from each one keeps itself running. Stop
   * is the control the person already reaches for, so it ends that too. A
   * queued job finds its row no longer PENDING and does nothing. The routines
   * the person can see and edit are not touched.
   */
  cancelTurn(userId: string, botId: string): boolean {
    const waiting = this.approvalHub.cancelBot(userId, botId);
    const stopped = this.tanstack.cancel(userId, botId);
    trackWorkerTask(
      botId,
      this.cancelFollowups(userId, botId).catch(() => undefined),
    );
    return stopped || waiting;
  }

  private async cancelFollowups(userId: string, botId: string): Promise<void> {
    await this.prisma.botFollowup.updateMany({
      where: { botId, userId, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
  }

  /** Rows are the pending authority; the hub's waiters are scoped to the principal. */
  listPendingApprovals(userId: string, botId: string) {
    return this.approvalHub.list(userId, botId);
  }

  async respondToApproval(
    userId: string,
    toolCallId: string,
    approved: boolean,
    reason?: string,
    editedArgs?: Json,
  ): Promise<'delivered' | 'not-waiting' | 'wrong-route'> {
    // A run's interrupt is answered on its chat route, where the durable
    // admission sees it; delivering it here would approve a call that never did.
    const run = await this.prisma.runInterrupt.findFirst({
      where: { id: toolCallId, userId },
      select: { id: true },
    });
    if (run !== null) return 'wrong-route';
    const delivered = await this.approvalHub.respond(userId, toolCallId, {
      approved,
      ...(reason !== undefined && { reason }),
      ...(editedArgs !== undefined && { editedArgs }),
    });
    return delivered ? 'delivered' : 'not-waiting';
  }
}
