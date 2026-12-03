import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  decryptCredential,
  encryptCredential,
  type CredentialBinding,
} from '../credentials/credential-cipher.js';
import { MCP_CREDENTIAL_KEY_VERSION, parseMcpCredentialKey } from '../credentials/mcp-keyring.js';

export interface WebhookSecretCipher {
  seal(userId: string, hookId: string, secret: string): string;
  open(userId: string, hookId: string, ciphertext: string): string;
}

const webhookBinding = (userId: string, hookId: string): CredentialBinding => ({
  userId,
  connectionId: `webhook:${hookId}`,
});

export const DEFAULT_WEBHOOK_CIPHER: WebhookSecretCipher = {
  seal(userId, hookId, secret) {
    return encryptCredential(secret, webhookBinding(userId, hookId), parseMcpCredentialKey())
      .ciphertext;
  },
  open(userId, hookId, ciphertext) {
    return decryptCredential(
      ciphertext,
      MCP_CREDENTIAL_KEY_VERSION,
      webhookBinding(userId, hookId),
      parseMcpCredentialKey(),
    );
  },
};

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('hex')}`;
}

export function hashWebhookSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export function signWebhookPayload(secret: string, rawBody: Buffer | string): string {
  const digest = createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

/**
 * Verifies an inbound HMAC-SHA256 webhook signature in constant time.
 * Accepts `sha256=<hex>` (GitHub / Crewaid convention) or bare `<hex>`.
 */
export function verifyWebhookSignature(
  secret: string,
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
): boolean {
  if (typeof signatureHeader !== 'string' || signatureHeader.trim() === '') return false;
  const trimmed = signatureHeader.trim();
  const providedHex = trimmed.toLowerCase().startsWith('sha256=')
    ? trimmed.slice(7).trim().toLowerCase()
    : trimmed.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;
  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeEqual(Buffer.from(providedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}
