import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';

import { ToolRegistry } from '../agent/tool-registry.js';
import { FollowupsService } from './followups.service.js';
import { routineTools } from './routine-tools.js';
import { RoutinesService } from './routines.service.js';

/**
 * `schedule_routine`, `cancel_routine`, `schedule_followup`, and `cancel_followup`
 * join the registry from the module that owns routines.
 */
@Injectable()
export class RoutineToolsRegistrar implements OnModuleInit {
  constructor(
    @Inject(ToolRegistry) private readonly registry: ToolRegistry,
    @Inject(RoutinesService) private readonly routines: RoutinesService,
    @Inject(FollowupsService) private readonly followups: FollowupsService,
  ) {}

  onModuleInit(): void {
    for (const registered of routineTools(this.routines, undefined, this.followups)) {
      this.registry.register(registered);
    }
  }
}
