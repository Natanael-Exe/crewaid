import {
  Body,
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ProactiveInitiativesQuerySchema,
  ProactiveRespondBodySchema,
  UpdateProactiveSettingsBodySchema,
  type Principal,
  type ProactiveInitiativesQuery,
  type ProactiveRespondBody,
  type UpdateProactiveSettingsBody,
} from '@crewaid/shared';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { OwnedResource } from '../ownership/owned-resource.decorator.js';
import { readProactiveManualCooldownMs } from './proactive.config.js';
import { ProactiveRunnerService } from './proactive-runner.service.js';
import { ProactiveService } from './proactive.service.js';

const MAX_TRACKED_COOLDOWNS = 2_000;

/**
 * REST `/proactive`. Settings, manual triggers (5-minute cooldown),
 * initiative history, inline feedback responses, and specialist handoffs.
 */
@Controller('proactive')
export class ProactiveController {
  private readonly manualCooldownMs = readProactiveManualCooldownMs(
    process.env['PROACTIVE_MANUAL_COOLDOWN_MS'],
  );
  private readonly lastManualRunMs = new Map<string, number>();

  constructor(
    @Inject(ProactiveService) private readonly proactive: ProactiveService,
    @Inject(ProactiveRunnerService) private readonly runner: ProactiveRunnerService,
  ) {}

  @Get('settings')
  getSettings(@CurrentUser() principal: Principal) {
    return this.proactive.getSettings(principal.userId);
  }

  @Patch('settings')
  updateSettings(
    @Body({ schema: UpdateProactiveSettingsBodySchema }) body: UpdateProactiveSettingsBody,
    @CurrentUser() principal: Principal,
  ) {
    return this.proactive.updateSettings(principal.userId, body);
  }

  @Post('run')
  async run(@CurrentUser() principal: Principal) {
    const nowMs = Date.now();
    const lastMs = this.lastManualRunMs.get(principal.userId);
    if (this.manualCooldownMs > 0 && lastMs !== undefined) {
      const remainingMs = this.manualCooldownMs - (nowMs - lastMs);
      if (remainingMs > 0) {
        const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            code: 'PROACTIVE_MANUAL_COOLDOWN',
            message: `Please wait ${retryAfterSeconds}s before triggering another proactive check-in.`,
            retryAfterSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const res = await this.runner.runForUser(principal.userId, { manual: true });
    if (res.outcome !== 'busy' && res.outcome !== 'no_model') {
      const recordedMs = Date.now();
      if (this.lastManualRunMs.size >= MAX_TRACKED_COOLDOWNS) {
        for (const [uid, ts] of this.lastManualRunMs) {
          if (recordedMs - ts >= this.manualCooldownMs) {
            this.lastManualRunMs.delete(uid);
          }
        }
      }
      this.lastManualRunMs.set(principal.userId, recordedMs);
    }
    return res;
  }

  @Get('initiatives')
  listInitiatives(
    @Query({ schema: ProactiveInitiativesQuerySchema }) query: ProactiveInitiativesQuery,
    @CurrentUser() principal: Principal,
  ) {
    return this.proactive.listInitiatives(principal.userId, query);
  }

  @Post('initiatives/:id/respond')
  @OwnedResource('initiative')
  respond(
    @Param('id') id: string,
    @Body({ schema: ProactiveRespondBodySchema }) body: ProactiveRespondBody,
    @CurrentUser() principal: Principal,
  ) {
    return this.proactive.respond(principal.userId, id, body);
  }

  @Post('initiatives/:id/handoff')
  @OwnedResource('initiative')
  handoff(@Param('id') id: string, @CurrentUser() principal: Principal) {
    return this.proactive.handoffToSpecialist(principal.userId, id);
  }
}
