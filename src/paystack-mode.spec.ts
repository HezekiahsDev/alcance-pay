import { ServiceUnavailableException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { loadConfig, PayConfig } from './config';
import { Cipher, hmacHex } from './common/crypto';
import { PaystackClient } from './paystack/paystack.client';
import { PaymentsService, subaccountFor } from './payments/payments.service';
import { PayoutsService } from './payouts/payouts.service';
import { WebhooksService } from './webhooks/webhooks.service';

const LIVE = 'sk_live_abc';
const TEST = 'sk_test_xyz';
const cfg = (keys: PayConfig['paystackKeys']): PayConfig => ({
  port: 0,
  paystackKeys: keys,
  paystackBaseUrl: 'https://paystack.test',
  cardEncryptionKey: randomBytes(32).toString('base64'),
});

const app = (over: Record<string, unknown> = {}): any => ({
  id: 'dali',
  paystackMode: 'LIVE',
  subaccountCode: null,
  referencePrefixes: ['DALI-'],
  callbackOrigins: ['https://dali.alcance.ng'],
  webhookUrl: 'http://dali/webhook',
  active: true,
  ...over,
});

/** fetch mock that records the Authorization header of each Paystack call. */
function mockFetch(data: unknown = {}) {
  const calls: Array<{ url: string; auth: string; body: any }> = [];
  global.fetch = jest.fn(async (url: any, init: any) => {
    calls.push({
      url: String(url),
      auth: init.headers.Authorization,
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: true, data }),
    } as any;
  }) as any;
  return calls;
}

describe('loadConfig Paystack keys', () => {
  const base = {
    DATABASE_URL: 'postgres://x',
    PAYSTACK_SECRET_KEY: LIVE,
    CARD_ENCRYPTION_KEY: 'k',
  };

  it('treats the test key as optional', () => {
    expect(loadConfig(base).paystackKeys).toEqual({ LIVE, TEST: undefined });
    expect(
      loadConfig({ ...base, PAYSTACK_TEST_SECRET_KEY: '  ' }).paystackKeys.TEST,
    ).toBeUndefined();
  });

  it('loads a test key', () => {
    expect(
      loadConfig({ ...base, PAYSTACK_TEST_SECRET_KEY: TEST }).paystackKeys,
    ).toEqual({ LIVE, TEST });
  });

  it('refuses a live key in the test slot', () => {
    expect(() =>
      loadConfig({ ...base, PAYSTACK_TEST_SECRET_KEY: 'sk_live_oops' }),
    ).toThrow(/sk_test_/);
  });

  it('still requires the live key', () => {
    expect(() =>
      loadConfig({ DATABASE_URL: 'x', CARD_ENCRYPTION_KEY: 'k' }),
    ).toThrow(/PAYSTACK_SECRET_KEY/);
  });
});

describe('PaystackClient modes', () => {
  const body = '{"event":"charge.success"}';

  it('reports which key signed a webhook', () => {
    const client = new PaystackClient(cfg({ LIVE, TEST }));
    expect(client.verifySignature(body, hmacHex('sha512', LIVE, body))).toBe(
      'LIVE',
    );
    expect(client.verifySignature(body, hmacHex('sha512', TEST, body))).toBe(
      'TEST',
    );
    expect(
      client.verifySignature(body, hmacHex('sha512', 'other', body)),
    ).toBeNull();
  });

  it('rejects test-signed events when no test key is configured', () => {
    const client = new PaystackClient(cfg({ LIVE }));
    expect(
      client.verifySignature(body, hmacHex('sha512', TEST, body)),
    ).toBeNull();
  });

  it('uses the key of the requested mode', async () => {
    const calls = mockFetch({ reference: 'r' });
    const client = new PaystackClient(cfg({ LIVE, TEST }));
    await client.verify('LIVE', 'r');
    await client.verify('TEST', 'r');
    expect(calls.map((c) => c.auth)).toEqual([
      `Bearer ${LIVE}`,
      `Bearer ${TEST}`,
    ]);
  });

  it('refuses TEST calls without a test key, before calling Paystack', async () => {
    const calls = mockFetch();
    const client = new PaystackClient(cfg({ LIVE }));
    expect(client.hasMode('TEST')).toBe(false);
    await expect(client.listBanks('TEST')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(calls).toHaveLength(0);
  });
});

describe('subaccountFor', () => {
  it('uses the subaccount in live mode only', () => {
    expect(subaccountFor(app({ subaccountCode: 'ACCT_1' }))).toBe('ACCT_1');
    expect(
      subaccountFor(app({ subaccountCode: 'ACCT_1', paystackMode: 'TEST' })),
    ).toBeUndefined();
    expect(subaccountFor(app())).toBeUndefined();
  });
});

const CARD_KEY = randomBytes(32).toString('base64');

describe('PaymentsService modes', () => {
  function build(rows: { payment?: any; card?: any } = {}) {
    const prisma: any = {
      payment: {
        create: jest.fn(async ({ data }: any) => ({ id: 'p1', ...data })),
        findUnique: jest.fn(async () => rows.payment ?? null),
        findUniqueOrThrow: jest.fn(async () => rows.payment),
        updateMany: jest.fn(async () => ({ count: 1 })),
        update: jest.fn(),
        delete: jest.fn(),
      },
      card: {
        findFirst: jest.fn(async () => rows.card ?? null),
        findMany: jest.fn(async () => []),
        findUnique: jest.fn(async () => null),
      },
    };
    const paystack: any = {
      initialize: jest.fn(async () => ({
        authorization_url: 'https://checkout',
        access_code: 'ac',
        reference: 'DALI-1',
      })),
      verify: jest.fn(async () => ({ status: 'success', amount: 500 })),
      chargeAuthorization: jest.fn(async () => ({ status: 'success' })),
    };
    const cipher = new Cipher(CARD_KEY);
    return {
      svc: new PaymentsService(prisma, paystack, cipher),
      prisma,
      paystack,
      cipher,
    };
  }

  it('starts a TEST-mode app checkout with the test key and no subaccount', async () => {
    const { svc, prisma, paystack } = build();
    await svc.createCheckout(
      app({ paystackMode: 'TEST', subaccountCode: 'ACCT_live' }),
      { email: 'a@b.com', amount: 500, reference: 'DALI-1' } as any,
    );
    expect(prisma.payment.create.mock.calls[0][0].data.paystackMode).toBe(
      'TEST',
    );
    const [mode, body] = paystack.initialize.mock.calls[0];
    expect(mode).toBe('TEST');
    expect(body.subaccount).toBeUndefined();
  });

  it('keeps LIVE checkouts on the live key with the subaccount', async () => {
    const { svc, paystack } = build();
    await svc.createCheckout(app({ subaccountCode: 'ACCT_live' }), {
      email: 'a@b.com',
      amount: 500,
      reference: 'DALI-2',
    } as any);
    const [mode, body] = paystack.initialize.mock.calls[0];
    expect(mode).toBe('LIVE');
    expect(body.subaccount).toBe('ACCT_live');
  });

  it('verifies a payment in its own mode, even after the app switches', async () => {
    const payment = {
      id: 'p1',
      appId: 'dali',
      reference: 'DALI-3',
      status: 'PENDING',
      paystackMode: 'TEST',
      amount: 500,
      currency: 'NGN',
    };
    const { svc, paystack } = build({ payment });
    await svc.verify(app({ paystackMode: 'LIVE' }), 'DALI-3');
    expect(paystack.verify).toHaveBeenCalledWith('TEST', 'DALI-3');
  });

  it("only lists and charges cards saved in the app's current mode", async () => {
    const { svc, prisma, paystack, cipher } = build();
    await svc.listCards(app({ paystackMode: 'TEST' }), 'u1');
    expect(prisma.card.findMany.mock.calls[0][0].where.paystackMode).toBe(
      'TEST',
    );

    await expect(
      svc.chargeCard(app({ paystackMode: 'TEST' }), {
        cardId: 'c1',
        amount: 500,
      } as any),
    ).rejects.toThrow('Card not found');
    expect(prisma.card.findFirst.mock.calls[0][0].where.paystackMode).toBe(
      'TEST',
    );
    expect(paystack.chargeAuthorization).not.toHaveBeenCalled();

    const card = {
      id: 'c1',
      appId: 'dali',
      customerId: 'u1',
      email: 'a@b.com',
      paystackMode: 'TEST',
      authorizationEncrypted: cipher.encrypt('AUTH_x'),
    };
    const ok = build({ card });
    ok.prisma.payment.findUniqueOrThrow = jest.fn(async () => ({
      id: 'p1',
      status: 'SUCCESS',
    }));
    await ok.svc.chargeCard(app({ paystackMode: 'TEST' }), {
      cardId: 'c1',
      amount: 500,
    } as any);
    expect(ok.paystack.chargeAuthorization.mock.calls[0][0]).toBe('TEST');
    expect(ok.prisma.payment.create.mock.calls[0][0].data.paystackMode).toBe(
      'TEST',
    );
  });
});

describe('PayoutsService modes', () => {
  function build(transfer: any = null) {
    const prisma: any = {
      transfer: {
        findUnique: jest.fn(async () => transfer),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
    };
    const paystack: any = {
      listBanks: jest.fn(async () => []),
      initiateTransfer: jest.fn(async () => ({
        status: 'success',
        transfer_code: 'TRF_1',
      })),
      verifyTransfer: jest.fn(async () => ({ status: 'success' })),
    };
    return { svc: new PayoutsService(prisma, paystack), prisma, paystack };
  }

  it("lists banks in the app's mode", async () => {
    const { svc, paystack } = build();
    await svc.banks(app({ paystackMode: 'TEST' }));
    expect(paystack.listBanks).toHaveBeenCalledWith('TEST', 'NGN');
  });

  it("starts and records a transfer in the app's mode", async () => {
    const { svc, prisma, paystack } = build();
    await svc.transfer(app({ paystackMode: 'TEST' }), {
      amount: 1000,
      recipientCode: 'RCP_1',
      reference: 'DALI-T1',
    });
    expect(prisma.transfer.create.mock.calls[0][0].data.paystackMode).toBe(
      'TEST',
    );
    expect(paystack.initiateTransfer.mock.calls[0][0]).toBe('TEST');
  });

  it("checks a transfer in its own mode, else the app's", async () => {
    const own = build({ appId: 'dali', paystackMode: 'TEST' });
    await own.svc.status(app({ paystackMode: 'LIVE' }), 'DALI-T1');
    expect(own.paystack.verifyTransfer).toHaveBeenCalledWith('TEST', 'DALI-T1');

    const legacy = build(null);
    await legacy.svc.status(app({ paystackMode: 'TEST' }), 'DALI-OLD');
    expect(legacy.paystack.verifyTransfer).toHaveBeenCalledWith(
      'TEST',
      'DALI-OLD',
    );
  });
});

describe('WebhooksService mode guard', () => {
  function build(opts: { payment?: any; app?: any }) {
    let stored: any;
    const prisma: any = {
      webhookEvent: {
        create: jest.fn(
          async ({ data }: any) => (stored = { id: 'e1', ...data }),
        ),
        update: jest.fn(async () => stored),
        delete: jest.fn(),
      },
      payment: { findUnique: jest.fn(async () => opts.payment ?? null) },
      transfer: {
        findUnique: jest.fn(async () => null),
        updateMany: jest.fn(),
      },
    };
    const apps: any = {
      findById: jest.fn(async () => null),
      findByReference: jest.fn(async () => opts.app ?? null),
    };
    const payments: any = { applyResult: jest.fn() };
    const delivery: any = { schedule: jest.fn() };
    return {
      svc: new WebhooksService(prisma, apps, payments, delivery),
      prisma,
      payments,
      delivery,
    };
  }
  const event = (reference: string) =>
    JSON.stringify({
      event: 'charge.success',
      data: { id: 7, reference, status: 'success' },
    });

  it('never applies a TEST event to a LIVE payment', async () => {
    const payment = { reference: 'DALI-1', paystackMode: 'LIVE', app: app() };
    const { svc, payments, delivery, prisma } = build({ payment });
    await svc.ingest(event('DALI-1'), 'sig', 'TEST');
    expect(prisma.webhookEvent.create.mock.calls[0][0].data.paystackMode).toBe(
      'TEST',
    );
    expect(payments.applyResult).not.toHaveBeenCalled();
    expect(delivery.schedule).not.toHaveBeenCalled();
  });

  it('never applies a LIVE event to a TEST payment', async () => {
    const payment = { reference: 'DALI-1', paystackMode: 'TEST', app: app() };
    const { svc, payments, delivery } = build({ payment });
    await svc.ingest(event('DALI-1'), 'sig', 'LIVE');
    expect(payments.applyResult).not.toHaveBeenCalled();
    expect(delivery.schedule).not.toHaveBeenCalled();
  });

  it('applies and forwards an event whose mode matches the payment', async () => {
    const payment = { reference: 'DALI-1', paystackMode: 'TEST', app: app() };
    const { svc, payments, delivery } = build({ payment });
    await svc.ingest(event('DALI-1'), 'sig', 'TEST');
    expect(payments.applyResult).toHaveBeenCalled();
    expect(delivery.schedule).toHaveBeenCalled();
  });

  it('does not forward a prefix-routed event to an app in the other mode', async () => {
    const { svc, delivery } = build({ app: app({ paystackMode: 'LIVE' }) });
    await svc.ingest(event('DALI-9'), 'sig', 'TEST');
    expect(delivery.schedule).not.toHaveBeenCalled();
    const test = build({ app: app({ paystackMode: 'TEST' }) });
    await test.svc.ingest(event('DALI-9'), 'sig', 'TEST');
    expect(test.delivery.schedule).toHaveBeenCalled();
  });

  it('keeps test dedupe keys apart and live keys in their old format', async () => {
    const live = build({});
    await live.svc.ingest(event('X-1'), 'sig', 'LIVE');
    expect(
      live.prisma.webhookEvent.create.mock.calls[0][0].data.dedupeKey,
    ).toBe('charge.success:7');
    const test = build({});
    await test.svc.ingest(event('X-1'), 'sig', 'TEST');
    expect(
      test.prisma.webhookEvent.create.mock.calls[0][0].data.dedupeKey,
    ).toBe('test:charge.success:7');
  });
});
