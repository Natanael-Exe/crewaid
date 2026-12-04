import { Inject, Injectable, Module, Optional, type OnModuleInit } from '@nestjs/common';

import { ToolRegistry } from '../agent/tool-registry.js';
import { BotsModule } from '../bots/bots.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { workTools } from './work-tools.js';
import { WorkToolsService } from './work-tools.service.js';
import { WorkspaceFileCaptureService } from './workspace-file-capture.service.js';
import { WorkModule } from './work.module.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';

/**
 * The task tools join the registry from here — the rule, a tool group
 * registers from wherever its dependencies live — so `WorkModule` itself
 * never depends on the agent loop.
 */
@Injectable()
export class WorkToolsRegistrar implements OnModuleInit {
  constructor(
    @Inject(ToolRegistry) private readonly registry: ToolRegistry,
    @Inject(WorkToolsService) private readonly service: WorkToolsService,
    @Optional()
    @Inject(WorkspaceFileCaptureService)
    private readonly capture?: WorkspaceFileCaptureService,
  ) {}

  onModuleInit(): void {
    for (const registered of workTools(this.service, this.capture))
      this.registry.register(registered);
  }
}

@Module({
  // AttachmentsModule: the task tools capture the files a task wrote.
  imports: [PrismaModule, AttachmentsModule, BotsModule, WorkModule],
  providers: [WorkToolsService, WorkToolsRegistrar],
  exports: [WorkToolsService],
})
export class WorkToolsModule {}
