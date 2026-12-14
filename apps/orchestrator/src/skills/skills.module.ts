import { Module } from '@nestjs/common';
import { ToolPolicyModule } from '../agent/policy/policy.module.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { BotsModule } from '../bots/bots.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SandboxModule } from '../sandbox/sandbox.module.js';
import { SeatControlModule } from '../screen/seat-control.service.js';
import { SkillJobServicesModule } from './skills-core.module.js';
import { SkillRunService } from './skill-run.service.js';
import { SkillToolsRegistrar } from './skill-tools.registrar.js';
import { SkillsController } from './skills.controller.js';
import { SkillsService } from './skills.service.js';

/** HTTP, desktop execution and agent tools stay in the server graph. */
@Module({
  imports: [
    ToolPolicyModule,
    SeatControlModule,
    PrismaModule,
    BotsModule,
    SandboxModule,
    AttachmentsModule,
    SkillJobServicesModule,
  ],
  controllers: [SkillsController],
  providers: [SkillToolsRegistrar, SkillRunService, SkillsService],
  exports: [SkillJobServicesModule, SkillRunService],
})
export class SkillsModule {}
