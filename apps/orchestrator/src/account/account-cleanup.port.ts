import type { Prisma } from '@prisma/client';

export const BILLING_ACCOUNT_CLEANUP = Symbol('BILLING_ACCOUNT_CLEANUP');

export interface BillingAccountCleanup {
  /**
   * Detaches VoiceCall rows from bots before a workspace reset while keeping
   * current-period billing usage intact.
   */
  prepareAccountReset(tx: Prisma.TransactionClient, userId: string): Promise<void>;
  /**
   * Removes non-FK billing rows and queues remote Stripe customer deletion
   * inside the account-deletion transaction.
   */
  prepareAccountDeletion(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<{ readonly hasRemoteCleanup: boolean }>;
  /** Drains queued remote Stripe deletions after commit. */
  sweep(): Promise<void>;
}
