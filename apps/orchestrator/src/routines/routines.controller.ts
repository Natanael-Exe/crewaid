import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  CreateRoutineBodySchema,
  UpdateRoutineBodySchema,
  type CreateRoutineBody,
  type Principal,
  type UpdateRoutineBody,
} from '@crewaid/shared';

import type { Routine } from '@prisma/client';

import { CurrentUser } from '../auth/current-user.decorator.js';
import { OwnedResource } from '../ownership/owned-resource.decorator.js';
import { nextFirings, routineEndDate } from './routine-schedule.js';
import { RoutinesService } from './routines.service.js';

/**
 * REST `/routines` — CRUD and run-now.
 *
 * Every `:id` route carries its ownership marker. Create has no id in
 * the path; the bot it names is in the BODY, which the guard does not read,
 * so the service scopes that lookup itself.
 */
@Controller('routines')
export class RoutinesController {
  constructor(@Inject(RoutinesService) private readonly routines: RoutinesService) {}

  @Get()
  async list(@CurrentUser() principal: Principal) {
    const routines = await this.routines.listWithHistory(principal.userId);
    const now = new Date();
    return routines.map((routine) => ({ ...routine, nextRunAt: nextRunAt(routine, now) }));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body({ schema: CreateRoutineBodySchema }) body: CreateRoutineBody,
    @CurrentUser() principal: Principal,
  ) {
    return this.routines.create(principal.userId, body);
  }

  @Patch(':id')
  @OwnedResource('routine')
  update(
    @Param('id') id: string,
    @Body({ schema: UpdateRoutineBodySchema }) body: UpdateRoutineBody,
    @CurrentUser() principal: Principal,
  ) {
    return this.routines.update(principal.userId, id, body);
  }

  @Delete(':id')
  @OwnedResource('routine')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string, @CurrentUser() principal: Principal): Promise<void> {
    await this.routines.remove(principal.userId, id);
  }

  /**
   * 202, not 200: the firing is queued, not done. The body is the routine as
   * it stands; its outcome lands in `lastStatus` like any scheduled firing's.
   */
  @Post(':id/run-now')
  @OwnedResource('routine')
  @HttpCode(HttpStatus.ACCEPTED)
  runNow(@Param('id') id: string, @CurrentUser() principal: Principal) {
    return this.routines.runNow(principal.userId, id);
  }
}

/** An estimate from the same timezone-aware cron parser used by the queue. */
function nextRunAt(routine: Routine, now: Date): Date | null {
  if (!routine.enabled) return null;
  try {
    const [next] = nextFirings({ pattern: routine.cron, tz: routine.timezone }, now, 1);
    if (next === undefined) return null;
    if (routine.endsOn !== null && next > routineEndDate(routine.endsOn, routine.timezone)) {
      return null;
    }
    return next;
  } catch {
    // Old schedules can outlive the runtime's timezone or cron support.
    return null;
  }
}
