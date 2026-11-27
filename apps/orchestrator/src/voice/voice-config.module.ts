import { Global, Module } from '@nestjs/common';
import { VOICE_CONFIG, processVoiceConfig } from './voice.config.js';

/**
 * Global voice provider switches (`VOICE_CONFIG`), shared by `VoiceModule` and
 * `ee/` call/billing modules without importing `ee/` from core (D-238).
 */
@Global()
@Module({
  providers: [{ provide: VOICE_CONFIG, useFactory: processVoiceConfig }],
  exports: [VOICE_CONFIG],
})
export class VoiceConfigModule {}
