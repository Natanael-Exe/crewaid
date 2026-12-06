import { type DynamicModule, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { TurnEventsModule } from '../../agent/turn-events.module.js';
import { SandboxModule } from '../../sandbox/sandbox.module.js';
import { hostedCallAgent, hostedSpeechKey, type BillingConfig } from './billing.config.js';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { SubscriptionSyncService } from './subscription-sync.service.js';
import { BillingComputePolicy } from './billing-compute.policy.js';
import { COMPUTE_POLICY } from '../../sandbox/compute-policy.js';
import { INCLUDED_MODELS } from '../../models/included-models.port.js';
import { IncludedModelsService } from './included-models.service.js';
import { HOSTED_VOICE } from '../../models/voice/hosted-voice.port.js';
import { HostedVoiceService } from './hosted-voice.service.js';
import { CALL_AGENT_FACTORIES, type CallAgentFactories } from '../voice/call-agent.js';
import { elevenLabsCallAgent } from '../voice/elevenlabs-agent.js';
import { fishCallAgent } from '../voice/fish-agent.js';
import { VoiceCallsController } from './voice-calls.controller.js';
import { VoiceCallsService } from './voice-calls.service.js';
import { BILLING_CONFIG, STRIPE_CLIENT } from './billing.tokens.js';
import { createStripeClient } from './stripe-client.js';
import { SandboxMeterService } from './sandbox-meter.service.js';
import { BILLING_ACCOUNT_CLEANUP } from '../../account/account-cleanup.port.js';
import { StripeCustomerDeletionService } from './stripe-customer-deletion.service.js';
import { VOICE_CONFIG, processVoiceConfig, type VoiceConfig } from '../../voice/voice.config.js';

/**
 * The hosted service's plans.
 *
 * Registered by `CloudAppModule` (D-238) only when `processBillingConfig`
 * answers, which is a cloud server with Stripe configured.
 * Anywhere else its routes do not exist and answer 404, so a self-hosted
 * server has no billing surface to misconfigure or probe.
 *
 * Global, for exports the rest of the server asks for optionally:
 * `COMPUTE_POLICY` for the sandbox lifecycle, `INCLUDED_MODELS` for the
 * model layer when Crewaid's own OpenRouter key is configured, and `HOSTED_VOICE`
 * when a key for the active speech provider is. Global rather than imported by
 * `SandboxModule`, because the lifecycle must not depend on billing — where
 * this module is absent the token is simply unregistered and nothing is limited.
 */
function callsOn(config: BillingConfig, voice: VoiceConfig): boolean {
  return hostedCallAgent(config, voice.calls) !== null;
}

@Module({})
export class BillingModule {
  static register(config: BillingConfig, voice: VoiceConfig = processVoiceConfig()): DynamicModule {
    const speechOn = hostedSpeechKey(config, voice.speech) !== null;
    const callsActive = callsOn(config, voice);
    return {
      module: BillingModule,
      global: true,
      // SandboxModule for the meter, which stops a computer whose owner is out
      // of hours. No cycle: the sandbox lifecycle asks for COMPUTE_POLICY only
      // optionally, through this module being global.
      imports: [PrismaModule, TurnEventsModule, SandboxModule],
      // Calls, only with the active call provider's key and voice agent.
      controllers: [BillingController, ...(callsActive ? [VoiceCallsController] : [])],
      providers: [
        { provide: BILLING_CONFIG, useValue: config },
        // Kept local (not exported) so BillingModule's explicit `voice` binds
        // its own services without colliding with AppModule's global VoiceConfigModule.
        { provide: VOICE_CONFIG, useValue: voice },
        { provide: STRIPE_CLIENT, useValue: createStripeClient(config) },
        BillingService,
        StripeCustomerDeletionService,
        { provide: BILLING_ACCOUNT_CLEANUP, useExisting: StripeCustomerDeletionService },
        SubscriptionSyncService,
        BillingComputePolicy,
        { provide: COMPUTE_POLICY, useExisting: BillingComputePolicy },
        // Counts computer time against each owner's plan.
        SandboxMeterService,
        // The included models, only with Crewaid's own OpenRouter key.
        ...(config.openrouterKey === null
          ? []
          : [
              IncludedModelsService,
              { provide: INCLUDED_MODELS, useExisting: IncludedModelsService },
            ]),
        // Speech on Crewaid's own key, only with a key for the active speech provider.
        ...(speechOn
          ? [HostedVoiceService, { provide: HOSTED_VOICE, useExisting: HostedVoiceService }]
          : []),
        ...(callsActive
          ? [
              {
                provide: CALL_AGENT_FACTORIES,
                useValue: {
                  elevenlabs: elevenLabsCallAgent,
                  fish: fishCallAgent,
                } satisfies CallAgentFactories,
              },
              VoiceCallsService,
            ]
          : []),
      ],
      exports: [
        BillingService,
        BILLING_ACCOUNT_CLEANUP,
        COMPUTE_POLICY,
        ...(config.openrouterKey === null ? [] : [INCLUDED_MODELS]),
        ...(speechOn ? [HOSTED_VOICE] : []),
      ],
    };
  }
}
