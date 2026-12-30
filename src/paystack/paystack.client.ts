import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PaystackMode } from '@prisma/client';
import { PAY_CONFIG, PayConfig } from '../config';
import { hmacHex, safeEqual } from '../common/crypto';

export interface PaystackAuthorization {
  authorization_code?: string;
  signature?: string;
  reusable?: boolean;
  channel?: string;
  brand?: string;
  card_type?: string;
  last4?: string;
  exp_month?: string;
  exp_year?: string;
  bank?: string;
}

/** The `data` of a Paystack transaction (verify, charge, charge.* events). */
export interface PaystackTransaction {
  id?: number;
  status?: string;
  reference?: string;
  amount?: number;
  currency?: string;
  channel?: string;
  gateway_response?: string;
  paid_at?: string | null;
  fees?: number | null;
  authorization?: PaystackAuthorization;
  metadata?: unknown;
}

interface Envelope<T> {
  status: boolean;
  message?: string;
  data: T;
}

/**
 * Thin Paystack REST client. Every call names the Paystack mode it runs in,
 * which picks the live or the test secret key.
 */
@Injectable()
export class PaystackClient {
  private readonly logger = new Logger(PaystackClient.name);

  constructor(@Inject(PAY_CONFIG) private readonly config: PayConfig) {}

  /**
   * The mode whose secret key signed a webhook body (Paystack signs live
   * events with the live key and test events with the test key), or null when
   * neither key matches.
   */
  verifySignature(
    rawBody: Buffer | string,
    signature: string | undefined,
  ): PaystackMode | null {
    if (!signature) return null;
    for (const mode of ['LIVE', 'TEST'] as const) {
      const key = this.config.paystackKeys[mode];
      if (key && safeEqual(hmacHex('sha512', key, rawBody), signature)) {
        return mode;
      }
    }
    return null;
  }

  /** True when the server holds a key for this mode. */
  hasMode(mode: PaystackMode): boolean {
    return !!this.config.paystackKeys[mode];
  }

  initialize(
    mode: PaystackMode,
    body: {
      email: string;
      amount: number;
      reference: string;
      currency: string;
      callback_url?: string;
      channels?: string[];
      metadata?: Record<string, unknown>;
      subaccount?: string;
    },
  ) {
    return this.request<{
      authorization_url: string;
      access_code: string;
      reference: string;
    }>(mode, 'POST', '/transaction/initialize', body);
  }

  verify(mode: PaystackMode, reference: string) {
    return this.request<PaystackTransaction>(
      mode,
      'GET',
      `/transaction/verify/${encodeURIComponent(reference)}`,
    );
  }

  chargeAuthorization(
    mode: PaystackMode,
    body: {
      authorization_code: string;
      email: string;
      amount: number;
      reference: string;
      currency: string;
      metadata?: Record<string, unknown>;
      subaccount?: string;
    },
  ) {
    return this.request<PaystackTransaction>(
      mode,
      'POST',
      '/transaction/charge_authorization',
      body,
    );
  }

  deactivateAuthorization(mode: PaystackMode, authorizationCode: string) {
    return this.request<unknown>(
      mode,
      'POST',
      '/customer/deactivate_authorization',
      { authorization_code: authorizationCode },
    );
  }

  // ─── Banks and transfers (payouts) ───────────────────────────────────────

  listBanks(mode: PaystackMode, currency = 'NGN') {
    return this.request<Array<{ name: string; code: string }>>(
      mode,
      'GET',
      `/bank?currency=${encodeURIComponent(currency)}&perPage=100`,
    );
  }

  resolveAccount(mode: PaystackMode, accountNumber: string, bankCode: string) {
    return this.request<{ account_number: string; account_name: string }>(
      mode,
      'GET',
      `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
    );
  }

  createTransferRecipient(
    mode: PaystackMode,
    body: {
      name: string;
      account_number: string;
      bank_code: string;
    },
  ) {
    return this.request<{ recipient_code: string }>(
      mode,
      'POST',
      '/transferrecipient',
      { type: 'nuban', currency: 'NGN', ...body },
    );
  }

  initiateTransfer(
    mode: PaystackMode,
    body: {
      amount: number;
      recipient: string;
      reference: string;
      reason?: string;
    },
  ) {
    return this.request<{ status: string; transfer_code: string }>(
      mode,
      'POST',
      '/transfer',
      { source: 'balance', ...body },
    );
  }

  /** Transfer by reference; null when Paystack has no such transfer. */
  verifyTransfer(mode: PaystackMode, reference: string) {
    return this.request<{ status: string; transfer_code?: string }>(
      mode,
      'GET',
      `/transfer/verify/${encodeURIComponent(reference)}`,
      undefined,
      { notFoundAsNull: true },
    );
  }

  private keyFor(mode: PaystackMode): string {
    const key = this.config.paystackKeys[mode];
    if (!key) {
      this.logger.error(`No Paystack ${mode} key configured`);
      throw new ServiceUnavailableException(
        `Paystack ${mode.toLowerCase()} mode is not configured`,
      );
    }
    return key;
  }

  private async request<T>(
    mode: PaystackMode,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    opts: { notFoundAsNull?: boolean } = {},
  ): Promise<T> {
    const key = this.keyFor(mode);
    let res: Response;
    try {
      res = await fetch(`${this.config.paystackBaseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      this.logger.error(
        `Paystack ${mode} ${method} ${path} unreachable`,
        err as Error,
      );
      throw new BadGatewayException('Payment provider unreachable');
    }
    if (res.status === 404 && opts.notFoundAsNull) return null as T;
    const json = (await res.json().catch(() => null)) as Envelope<T> | null;
    if (!res.ok || !json?.status) {
      this.logger.warn(
        `Paystack ${mode} ${method} ${path} → ${res.status}: ${json?.message ?? 'no body'}`,
      );
      const message = json?.message || `Payment provider error (${res.status})`;
      // Paystack rejected the input (e.g. an account that doesn't resolve):
      // pass its message on as a client error. Auth/rate/server problems on
      // Paystack's side are a 502.
      if ([400, 404, 422].includes(res.status)) {
        throw new BadRequestException(message);
      }
      throw new BadGatewayException(message);
    }
    return json.data;
  }
}
