import { ToolPolicyModule } from '../agent/policy/policy.module.js';
import { Module } from '@nestjs/common';
import { SeatControlModule } from '../screen/seat-control.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { BotsController } from './bots.controller.js';
import { BotsService } from './bots.service.js';
import { MessagesController } from '../messages/messages.controller.js';
import { ApprovalsController } from '../agent/approvals.controller.js';
import { TurnsController } from '../agent/turns.controller.js';
import { TurnHistoryService } from '../agent/turn-history.service.js';
import { MessagesService } from '../messages/messages.service.js';
import { TurnControlService } from '../agent/turn-control.service.js';
import { TurnEventsModule } from '../agent/turn-events.module.js';
import { SandboxModule } from '../sandbox/sandbox.module.js';
import { ToolRegistry } from '../agent/tool-registry.js';
import { TurnConnectors } from '../agent/turn-connectors.js';
import { TurnPlugins } from '../agent/turn-plugins.js';
import { TanStackTurns } from '../agent/tanstack-turns.js';
import {
  AgentBrowserService,
  PLAYWRIGHT_CONNECT,
  connectPlaywright,
} from '../agent/agent-browser.service.js';
import { AgentAttachmentService } from '../agent/agent-attachment.service.js';
import { ToolsController } from '../agent/tools.controller.js';
import { previewTools } from '../agent/preview-tools.js';
import { visualTools } from '../agent/visual-tools.js';
import { planTools } from '../agent/plan-tool.js';
import { askUserTools } from '../agent/ask-user-tool.js';
import { browserTools } from '../agent/browser-tools.js';
import { boardTools } from '../agent/board-tools.js';
import { BoardStoreService } from '../agent/board-store.service.js';
import { memoryTools } from '../agent/memory-tools.js';
import { identityTools } from '../agent/identity-tools.js';
import { computerTools } from '../agent/computer-tools.js';
import { codingTools } from '../agent/coding-tools.js';
import { codeTaskTool } from '../agent/code-task-tool.js';
import { CODING_RUNNER, type CodingRunner } from '../agent/coding/coding-runner.port.js';
import { CodingRunStoreService } from '../agent/coding/coding-run-store.service.js';
import { BuiltInCodingRunner } from '../agent/execution/builtin-coding-runner.js';
import { ToolPolicyStateService } from '../agent/policy/state.service.js';
import { ModelResolutionService } from '../models/model-resolution.service.js';
import { StructuredLogger } from '../logging/structured-logger.js';
import { processTools } from '../agent/process-tools.js';
import { machineTools } from '../agent/machine-tools.js';
import { fileTransferTools } from '../agent/file-transfer-tools.js';
import { MachineProcessService } from '../sandbox/machine-process.service.js';
import { botTools } from '../agent/bot-tools.js';
import { AttachmentsModule } from '../attachments/attachments.module.js';
import { AttachmentsService } from '../attachments/attachments.service.js';
import { AgentSessionService } from '../agent/agent-session.service.js';
import { ModelsModule } from '../models/models.module.js';
import { LoggingModule } from '../logging/logging.module.js';
import { SandboxProviderModule } from '../sandbox/sandbox-provider.module.js';
import { UsageModule } from '../usage/usage.module.js';
import { MemoryModule } from '../memory/memory.module.js';
import { MemoryService } from '../memory/memory.service.js';
import { AiTelemetryModule } from '../telemetry/ai-telemetry.module.js';
import { AiTelemetryService } from '../telemetry/ai-telemetry.js';
import { VoiceConfigModule } from '../voice/voice-config.module.js';
import { VoiceModule } from '../voice/voice.module.js';
import { WebSearchModule } from '../web-search/web-search.module.js';

/**
 * Bot + message domain and the chat turn coordinator.
 *
 * One module because MessagesService depends on bot ownership resolution;
 * splitting them would trade a real dependency for two exports.
 */
@Module({
  imports: [
    ToolPolicyModule,
    SeatControlModule,
    PrismaModule,
    LoggingModule,
    SandboxProviderModule,
    UsageModule,
    MemoryModule,
    TurnEventsModule,
    SandboxModule,
    // The machine-level built-ins auto-attach their evidence (a screen
    // recording claims the reply like attach_file does), so the registration
    // needs `AgentAttachmentService`.
    AttachmentsModule,
    // The chat producer assembles from this module and resolves its model
    // through ModelsModule, so the import stays with the services it serves.
    ModelsModule,
    AiTelemetryModule,
    VoiceConfigModule,
    VoiceModule,
    WebSearchModule,
  ],
  controllers: [
    BotsController,
    MessagesController,
    ApprovalsController,
    TurnsController,
    ToolsController,
  ],
  providers: [
    BotsService,
    MessagesService,
    TurnControlService,
    TurnHistoryService,
    BoardStoreService,
    CodingRunStoreService,
    {
      provide: CODING_RUNNER,
      useFactory: (
        models: ModelResolutionService,
        browsers: AgentBrowserService,
        processes: MachineProcessService,
        policyState: ToolPolicyStateService,
        logger: StructuredLogger,
        telemetry: AiTelemetryService,
      ): CodingRunner =>
        new BuiltInCodingRunner({
          resolveUtility: (userId) => models.resolveUtility(userId),
          resolveModel: (userId, modelRef) => models.resolveText(userId, modelRef),
          machines: browsers,
          processes,
          policyState,
          logger,
          telemetry,
        }),
      inject: [
        ModelResolutionService,
        AgentBrowserService,
        MachineProcessService,
        ToolPolicyStateService,
        StructuredLogger,
        AiTelemetryService,
      ],
    },
    {
      provide: ToolRegistry,
      useFactory: (
        memories: MemoryService,
        browsers: AgentBrowserService,
        attachments: AgentAttachmentService,
        bots: BotsService,
        boardStore: BoardStoreService,
        processes: MachineProcessService,
        codingRunner: CodingRunner,
        codingRuns: CodingRunStoreService,
        conversationFiles: AttachmentsService,
      ): ToolRegistry => {
        const registry = new ToolRegistry();
        for (const entry of previewTools()) registry.register(entry);
        for (const entry of visualTools()) registry.register(entry);
        for (const entry of planTools()) registry.register(entry);
        for (const entry of askUserTools()) registry.register(entry);
        for (const entry of browserTools()) registry.register(entry);
        for (const entry of computerTools({ machines: browsers })) registry.register(entry);
        for (const entry of codingTools()) registry.register(entry);
        for (const entry of processTools({ machines: browsers, processes }))
          registry.register(entry);
        registry.register(codeTaskTool({ runner: codingRunner, runs: codingRuns, memories }));
        for (const entry of machineTools({ machines: browsers, attachments }))
          registry.register(entry);
        for (const entry of fileTransferTools({ files: conversationFiles }))
          registry.register(entry);
        for (const entry of botTools({ bots })) registry.register(entry);
        for (const entry of identityTools()) registry.register(entry);
        for (const entry of boardTools(boardStore)) registry.register(entry);
        for (const entry of memoryTools(memories)) registry.register(entry);
        return registry;
      },
      inject: [
        MemoryService,
        AgentBrowserService,
        AgentAttachmentService,
        BotsService,
        BoardStoreService,
        MachineProcessService,
        CODING_RUNNER,
        CodingRunStoreService,
        AttachmentsService,
      ],
    },
    // The holder a turn asks for a bot's plugin tools. Empty until
    // `McpModule` registers itself into it, the same way the tool groups
    // register into `ToolRegistry` from wherever their dependencies live.
    TurnPlugins,
    // The holder a turn asks for opt-in local connector tools. Empty until
    // `ConnectorsModule` registers itself into it on init.
    TurnConnectors,
    // The holder `ChatSendService` registers itself into, so background
    // triggers reach the producer without importing the module that imports
    // this one.
    TanStackTurns,
    AgentBrowserService,
    { provide: PLAYWRIGHT_CONNECT, useValue: connectPlaywright },
    AgentSessionService,
  ],
  exports: [
    BotsService,
    MessagesService,
    AttachmentsModule,
    TurnEventsModule,
    TurnControlService,
    ToolRegistry,
    TurnPlugins,
    TurnConnectors,
    TanStackTurns,
    // The TanStack send route assembles a turn from the same services
    // this module already owns, rather than constructing its own browser or
    // session service — two of either would be two views of one machine.
    AgentBrowserService,
    AgentSessionService,
    // The TanStack backend records its model calls into the same sink.
    AiTelemetryModule,
    CODING_RUNNER,
    CodingRunStoreService,
  ],
})
export class BotsModule {}
