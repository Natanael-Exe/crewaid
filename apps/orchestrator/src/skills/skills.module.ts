import { ToolPolicyModule } from '../agent/policy/policy.module.js';
import { SeatControlModule } from '../screen/seat-control.service.js';
import { Module } from '@nestjs/common';
import { queuePort } from '../common/queue-core.module.js';

import { PrismaModule } from '../prisma/prisma.module.js';
import { ModelsModule } from '../models/models.module.js';
import { BotsModule } from '../bots/bots.module.js';
import { SandboxModule } from '../sandbox/sandbox.module.js';
import { SkillCompileService } from './skill-compile.service.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { SkillReviseService } from './skill-revise.service.js';
import { BullSkillReviseQueue, SKILL_REVISE_QUEUE } from './skill-revise.queue.js';
import { SkillRunService } from './skill-run.service.js';
import { SkillToolsRegistrar } from './skill-tools.registrar.js';
import { SkillsController } from './skills.controller.js';
import { SkillsService } from './skills.service.js';
import {
  BullSkillCompileQueue,
  SKILL_COMPILE_QUEUE,
  UNCONFIGURED_QUEUE,
} from './skill-compile.queue.js';

/**
 * Skill compilation and the review surface that gets a
 * compiled skill approved and run.
 *
 * `BotsModule` for `TurnEventBus` — the same already-exported provider chat
 * and sandboxes emit through, because a client holds one socket and does not
 * care which subsystem a frame came from.
 *
 * `SandboxModule` for the run path: `SkillRunService` reaches the
 * bot's bridge through `SandboxReadinessService` and the provider, which is
 * the one entry point §16 gives every caller that needs a computer. The
 * dependency runs one way — sandbox knows nothing about skills — so there is
 * no cycle.
 *
 * This module deliberately knows nothing about `RecordingsModule`, though it
 * reads and settles `Recording` rows. The dependency runs one way — recordings
 * enqueue, this compiles — and pointing it back the other way to reuse
 * `RecordingsService.settle` would be a cycle bought for one `update`. The
 * compare-and-set on `state: 'COMPILING'` is what keeps the two honest instead.
 */
@Module({
  imports: [
    ToolPolicyModule,
    SeatControlModule,
    PrismaModule,
    BotsModule,
    SandboxModule,
    // The compiler resolves its model per recording OWNER now.
    ModelsModule,
    // The compiler reads recording screenshots from the artifact store, and
    // the skill tools attach what a run produces.
    AttachmentsModule,
  ],
  controllers: [SkillsController],
  providers: [
    // Run_skill/attach_file/send_message join the registry here,
    // where SkillRunService already is.
    SkillToolsRegistrar,
    SkillCompileService,
    SkillReviseService,
    SkillRunService,
    SkillsService,
    queuePort(SKILL_COMPILE_QUEUE, BullSkillCompileQueue, UNCONFIGURED_QUEUE),
    // Without Redis a revision still runs in-process (SkillReviseService.request).
    queuePort(SKILL_REVISE_QUEUE, BullSkillReviseQueue, null),
  ],
  exports: [SkillCompileService, SkillReviseService, SkillRunService, SKILL_COMPILE_QUEUE],
})
export class SkillsModule {}
