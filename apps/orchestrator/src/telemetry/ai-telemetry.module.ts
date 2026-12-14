import { Module } from '@nestjs/common';
import { AI_TELEMETRY, AiTelemetryService } from './ai-telemetry.js';

@Module({
  providers: [AiTelemetryService, { provide: AI_TELEMETRY, useExisting: AiTelemetryService }],
  exports: [AI_TELEMETRY, AiTelemetryService],
})
export class AiTelemetryModule {}
