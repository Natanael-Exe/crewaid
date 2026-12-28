import { NativeToolInputs, type Json, type NativeToolName } from '@crewaid/shared';
import { agentInstructionBlocks } from '../agent-instructions.js';
import {
  FOLLOW_UP_LEAD,
  RETAINED_SCREENSHOTS,
} from '../execution/tool-history-projection.js';
import { inlineJsonSchemaRefs, toolInputJsonSchema } from '../tool-contract.js';

export type JsonSchemaObject = Record<string, Json>;

export const TRAINING_CONTRACT_VERSION = '2026-12-20.v1';

export const CANONICAL_DESKTOP = {
  widthPx: 1280,
  heightPx: 800,
} as const;

export interface TrainingContractFixture {
  readonly version: string;
  readonly canonicalDesktop: {
    readonly widthPx: number;
    readonly heightPx: number;
  };
  readonly retainedScreenshots: number;
  readonly imagePlacement: 'follow-up';
  readonly followUpLead: string;
  readonly featureFlags: {
    readonly deferredTools: false;
    readonly turnClock: false;
  };
  readonly sharedPromptPrefix: string;
  readonly tools: Record<NativeToolName, JsonSchemaObject>;
}

/**
 * Assemble the frozen Crewaid harness contract consumed by the external
 * training/evaluation pipeline so tool schemas, prompt prefix, screenshot
 * placement, and canonical desktop dimensions stay locked to runtime code.
 */
export function buildTrainingContractFixture(): TrainingContractFixture {
  const tools = Object.fromEntries(
    Object.entries(NativeToolInputs).map(([name, schema]) => [
      name,
      inlineJsonSchemaRefs(toolInputJsonSchema(schema)),
    ]),
  ) as Record<NativeToolName, JsonSchemaObject>;

  return {
    version: TRAINING_CONTRACT_VERSION,
    canonicalDesktop: {
      widthPx: CANONICAL_DESKTOP.widthPx,
      heightPx: CANONICAL_DESKTOP.heightPx,
    },
    retainedScreenshots: RETAINED_SCREENSHOTS,
    imagePlacement: 'follow-up',
    followUpLead: FOLLOW_UP_LEAD,
    featureFlags: {
      deferredTools: false,
      turnClock: false,
    },
    sharedPromptPrefix: agentInstructionBlocks().sharedPrefix,
    tools,
  };
}
