import type { PaystackMode } from '@prisma/client';

/** Typed configuration read once from the environment. */
export interface PayConfig {
  port: number;
  /**
   * Paystack secret key per mode. LIVE (PAYSTACK_SECRET_KEY) is required;
   * TEST (PAYSTACK_TEST_SECRET_KEY) is optional and only needed once an app is
   * switched to TEST mode.
   */
  paystackKeys: { LIVE: string; TEST?: string };
  paystackBaseUrl: string;
  cardEncryptionKey: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PayConfig {
  const missing = [
    'DATABASE_URL',
    'PAYSTACK_SECRET_KEY',
    'CARD_ENCRYPTION_KEY',
  ].filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}`,
    );
  }
  const testKey = env.PAYSTACK_TEST_SECRET_KEY?.trim() || undefined;
  if (testKey && !testKey.startsWith('sk_test_')) {
    // A live key here would make "test" payments charge real money.
    throw new Error('PAYSTACK_TEST_SECRET_KEY must be a Paystack sk_test_ key');
  }
  return {
    port: Number(env.PORT ?? 4500),
    paystackKeys: { LIVE: env.PAYSTACK_SECRET_KEY!, TEST: testKey },
    paystackBaseUrl: (
      env.PAYSTACK_BASE_URL ?? 'https://api.paystack.co'
    ).replace(/\/$/, ''),
    cardEncryptionKey: env.CARD_ENCRYPTION_KEY!,
  };
}

export type { PaystackMode };

export const PAY_CONFIG = Symbol('PAY_CONFIG');
