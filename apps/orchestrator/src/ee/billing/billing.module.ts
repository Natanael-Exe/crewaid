import { type DynamicModule, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module.js';
import { TurnEventsModule } from '../../agent/turn-events.module.js';
import { OpenRouterCatalogModule } from '../../models/openrouter-catalog.module.js';
import { SandboxModule } from '../../sandbox/sandbox.module.js';
import { hostedCallAgent, type BillingConfig } from './billing.config.js';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { SubscriptionSyncService } from './subscription-sync.service.js';
import { meteringProviders } from './worker-billing.module.js';
import { CALL_AGENT_FACTORIES, type CallAgentFactories } from '../voice/call-agent.js';
import { elevenLabsCallAgent } from '../voice/elevenlabs-agent.js';
import { fishCallAgent } from '../voice/fish-agent.js';
import { VoiceCallsController } from './voice-calls.controller.js';
import { VoiceCallsService } from './voice-calls.service.js';
import { BILLING_CONFIG, STRIPE_CLIENT, WORKER_BILLING_CONFIG } from './billing.tokens.js';
import { createStripeClient } from './stripe-client.js';
import { SandboxMeterService } from './sandbox-meter.service.js';
import { BILLING_ACCOUNT_CLEANUP } from '../../account/account-cleanup.port.js';
import { StripeCustomerDeletionService } from './stripe-customer-deletion.service.js';
import { processVoiceConfig, type VoiceConfig } from '../../voice/voice.config.js';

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
 * model layer when Crewaid's own OpenRouter key or custom included endpoint is
 * configured, and `HOSTED_VOICE`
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
    const metering = meteringProviders(config, voice);
    const callsActive = callsOn(config, voice);
    return {
      module: BillingModule,
      global: true,
      // SandboxModule for the meter, which stops a computer whose owner is out
      // of hours. No cycle: the sandbox lifecycle asks for COMPUTE_POLICY only
      // optionally, through this module being global.
      imports: [PrismaModule, TurnEventsModule, SandboxModule, OpenRouterCatalogModule],
      // Calls, only with the active call provider's key and voice agent.
      controllers: [BillingController, ...(callsActive ? [VoiceCallsController] : [])],
      providers: [
        { provide: BILLING_CONFIG, useValue: config },
        { provide: WORKER_BILLING_CONFIG, useExisting: BILLING_CONFIG },
        ...metering.providers,
        { provide: STRIPE_CLIENT, useValue: createStripeClient(config) },
        BillingService,
        StripeCustomerDeletionService,
        { provide: BILLING_ACCOUNT_CLEANUP, useExisting: StripeCustomerDeletionService },
        SubscriptionSyncService,
        SandboxMeterService,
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
      exports: [BillingService, BILLING_ACCOUNT_CLEANUP, ...metering.exports],
    };
  }
}
