import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

export type MessageWorkProvenance = {
  readonly taskId: string | null;
  readonly routineId: string | null;
  readonly goalId: string | null;
};

/**
 * The Work provenance (task, routine, goal) a delegated message carries.
 *
 * `send_message` carries it so the recipient's message preserves which task,
 * routine, or goal the work came from, which files the recipient's deliverables
 * properly instead of leaving delegated routine work UNFILED (D-136 / D-250).
 * It is context, not a capability: owner-checked when sent, and again at
 * delivery, since it may be gone by then.
 */
@Injectable()
export class TaskContext {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** The task the sending turn's own trigger message was about, if any. */
  async ofMessage(userId: string, messageId: string): Promise<string | null> {
    return (await this.contextOfMessage(userId, messageId)).taskId;
  }

  /** Full task, routine, and goal provenance inherited from a trigger message. */
  async contextOfMessage(userId: string, messageId: string): Promise<MessageWorkProvenance> {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversation: { bot: { userId } } },
      select: {
        taskId: true,
        routineId: true,
        goalId: true,
        routine: { select: { goalId: true } },
      },
    });
    return {
      taskId: message?.taskId ?? null,
      routineId: message?.routineId ?? null,
      goalId: message?.goalId ?? message?.routine?.goalId ?? null,
    };
  }

  /** The task id if it is one of the user's tasks, else null. */
  async owned(userId: string, taskId: string): Promise<string | null> {
    const task = await this.prisma.task.findFirst({
      where: { id: taskId, userId },
      select: { id: true },
    });
    return task?.id ?? null;
  }

  /** The routine id if it is one of the user's routines, else null. */
  async ownedRoutine(userId: string, routineId: string): Promise<string | null> {
    const routine = await this.prisma.routine.findFirst({
      where: { id: routineId, bot: { userId } },
      select: { id: true },
    });
    return routine?.id ?? null;
  }

  /** The goal id if it is one of the user's goals, else null. */
  async ownedGoal(userId: string, goalId: string): Promise<string | null> {
    const goal = await this.prisma.goal.findFirst({
      where: { id: goalId, userId },
      select: { id: true },
    });
    return goal?.id ?? null;
  }
}
