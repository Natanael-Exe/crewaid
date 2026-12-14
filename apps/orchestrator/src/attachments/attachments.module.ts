import { Module } from '@nestjs/common';
import { PROCESS_POLICY } from '../common/queue-core.module.js';
import type { ProcessPolicy } from '../common/process-policy.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TurnEventsModule } from '../agent/turn-events.module.js';
import { AttachmentsController } from './attachments.controller.js';
import { AttachmentsService } from './attachments.service.js';
import { WorkspaceFileCaptureService } from '../work/workspace-file-capture.service.js';
import { AgentAttachmentService } from '../agent/agent-attachment.service.js';
import { AttachmentReaperService } from './reaper.service.js';
import { ArtifactStoreModule } from './artifact-store.module.js';
import { ARTIFACT_REAP_ON_QUEUE } from './artifact-reap.queue.js';

/**
 * D-019 upload/download, D-031 retention and capacity, and the D-220 store
 * every artifact reader and writer goes through.
 *
 * Not global: every module that injects the store or one of these services
 * imports this module, so the dependency is written where it is taken and a
 * module boots in a test without relying on this one being loaded elsewhere.
 */
@Module({
  imports: [
    PrismaModule,
    ArtifactStoreModule,
    // `AgentAttachmentService` announces a bot-side claim on the §4.2 bus the
    // moment it lands (`message.attachments`), so the bus has to be resolvable
    // where the service is provided. TurnEventsModule is the extracted leaf
    // that owns it — importing it here is the same dependency the turn service
    // declares, not a new one.
    TurnEventsModule,
  ],
  controllers: [AttachmentsController],
  providers: [
    AttachmentsService,
    AttachmentReaperService,
    AgentAttachmentService,
    WorkspaceFileCaptureService,
    {
      provide: ARTIFACT_REAP_ON_QUEUE,
      inject: [PROCESS_POLICY],
      useFactory: (policy: ProcessPolicy) => policy.redisUrl !== null,
    },
  ],
  exports: [
    ArtifactStoreModule,
    AttachmentsService,
    AttachmentReaperService,
    AgentAttachmentService,
    WorkspaceFileCaptureService,
  ],
})
export class AttachmentsModule {}
