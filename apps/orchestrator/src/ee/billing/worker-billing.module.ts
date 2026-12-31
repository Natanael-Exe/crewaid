import { type DynamicModule, Module } from '@nestjs/common';
import { TurnEventsModule } from '../../agent/turn-events.module.js';
import {
  HOSTED_DECISION_MODEL,
  type HostedDecisionModel,
} from '../../models/hosted-decision.port.js';
import { INCLUDED_MODELS } from '../../models/included-models.port.js';
import { OpenRouterCatalogModule } from '../../models/openrouter-catalog.module.js';
import { HOSTED_VOICE } from '../../models/voice/hosted-voice.port.js';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { COMPUTE_POLICY } from '../../sandbox/compute-policy.js';
import { VOICE_CONFIG, processVoiceConfig, type VoiceConfig } from '../../voice/voice.config.js';
import { HOSTED_WEB_SEARCH } from '../../web-search/hosted-web-search.port.js';
import { BillingComputePolicy } from './billing-compute.policy.js';
import { hostedSpeechKey, type WorkerBillingConfig } from './billing.config.js';
import { WORKER_BILLING_CONFIG } from './billing.tokens.js';
import { EntitlementLedgerService } from './entitlement-ledger.service.js';
import { HostedVoiceService } from './hosted-voice.service.js';
import { HostedWebSearchService } from './hosted-web-search.service.js';
import { IncludedModelsService } from './included-models.service.js';

/** Both process roles expose the same metering ports for the configured providers. */
export function meteringProviders(config: WorkerBillingConfig, voice: VoiceConfig) {
  const includedModelsOn = config.openrouterKey !== null || config.includedBaseUrl !== null;
  const speechOn = hostedSpeechKey(config, voice.speech) !== null;
  const decisionModel =
    config.decisionModel !== null && config.openrouterKey !== null
      ? ({ model: config.decisionModel, apiKey: config.openrouterKey } satisfies HostedDecisionModel)
      : null;
  return {
    providers: [
      // Keep this module's explicit voice selection local to avoid overriding the global config.
      { provide: VOICE_CONFIG, useValue: voice },
      EntitlementLedgerService,
      BillingComputePolicy,
      { provide: COMPUTE_POLICY, useExisting: BillingComputePolicy },
      ...(includedModelsOn
        ? [IncludedModelsService, { provide: INCLUDED_MODELS, useExisting: IncludedModelsService }]
        : []),
      ...(speechOn
        ? [HostedVoiceService, { provide: HOSTED_VOICE, useExisting: HostedVoiceService }]
        : []),
      ...(config.exaKey === null
        ? []
        : [
            HostedWebSearchService,
            { provide: HOSTED_WEB_SEARCH, useExisting: HostedWebSearchService },
          ]),
      ...(decisionModel === null
        ? []
        : [{ provide: HOSTED_DECISION_MODEL, useValue: decisionModel }]),
    ],
    exports: [
      COMPUTE_POLICY,
      ...(includedModelsOn ? [INCLUDED_MODELS] : []),
      ...(speechOn ? [HOSTED_VOICE] : []),
      ...(config.exaKey === null ? [] : [HOSTED_WEB_SEARCH]),
      ...(decisionModel === null ? [] : [HOSTED_DECISION_MODEL]),
    ],
  };
}

/** Headless metering only. Payment routes, call agents and periodic sweeps belong to the API. */
@Module({})
export class WorkerBillingModule {
  static register(
    config: WorkerBillingConfig,
    voice: VoiceConfig = processVoiceConfig(),
  ): DynamicModule {
    const metering = meteringProviders(config, voice);
    return {
      module: WorkerBillingModule,
      global: true,
      imports: [PrismaModule, TurnEventsModule, OpenRouterCatalogModule],
      providers: [{ provide: WORKER_BILLING_CONFIG, useValue: config }, ...metering.providers],
      exports: [EntitlementLedgerService, ...metering.exports],
    };
  }
}
