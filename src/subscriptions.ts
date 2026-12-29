import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ApiError } from './auth.js';
import { config } from './config.js';
import { inTransaction, pool } from './db.js';

type Plan = 'Starter' | 'Business' | 'Enterprise';
type Cadence = 'monthly' | 'yearly';
type RazorpayLink = {
  id?: unknown;
  payment_id?: unknown;
  short_url?: unknown;
  status?: unknown;
  amount?: unknown;
  amount_paid?: unknown;
  currency?: unknown;
  payments?: unknown;
};

const monthlyPrices: Record<Plan, number> = {
  Starter: 799,
  Business: 1499,
  Enterprise: 2999,
};

function requireRazorpayConfig(): void {
  if (!config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) {
    throw new ApiError(
      503,
      'PAYMENTS_NOT_CONFIGURED',
      'Razorpay payments are not configured. Add the Razorpay test or live keys to the API environment.',
    );
  }
}

async function razorpayRequest(
  path: string,
  method: 'GET' | 'POST',
  body?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<RazorpayLink> {
  requireRazorpayConfig();
  const credentials = Buffer.from(
    `${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`,
  ).toString('base64');
  let response: globalThis.Response;
  try {
    response = await fetch(`https://api.razorpay.com/v1${path}`, {
      method,
      headers: {
        authorization: `Basic ${credentials}`,
        'content-type': 'application/json',
        ...extraHeaders,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new ApiError(502, 'RAZORPAY_UNAVAILABLE', 'Could not connect to Razorpay. Try again.');
  }
  const payload = await response.json().catch(() => null) as RazorpayLink | null;
  if (!response.ok || !payload) {
    throw new ApiError(502, 'RAZORPAY_REQUEST_FAILED', 'Razorpay could not process this payment request.');
  }
  return payload;
}

type CancellationPreview = {
  active: boolean;
  originalAmountPaise: number;
  usedDays: number;
  remainingDays: number;
  refundableBeforeFeePaise: number;
  feePaise: number;
  refundAmountPaise: number;
  paymentLinkId: string | null;
  paymentId: string | null;
};

type CancellationRow = {
  status: string;
  cadence: Cadence;
  expires_at: Date | null;
  period_started_at: Date | null;
  payment_link_id: string | null;
  payment_id: string | null;
  amount_paise: number | null;
};

function cancellationPreview(row: CancellationRow | undefined): CancellationPreview {
  if (!row) {
    return {
      active: false, originalAmountPaise: 0, usedDays: 0, remainingDays: 0,
      refundableBeforeFeePaise: 0, feePaise: 0, refundAmountPaise: 0,
      paymentLinkId: null, paymentId: null,
    };
  }
  const active = row.status === 'active' && row.expires_at !== null;
  const expiry = row.expires_at?.getTime() ?? 0;
  const intervalMs = row.expires_at && row.period_started_at
    ? row.expires_at.getTime() - row.period_started_at.getTime()
    : 0;
  const now = Date.now();
  const remainingMs = active && intervalMs > 0
    ? Math.max(0, Math.min(intervalMs, expiry - now))
    : 0;
  const remainingDays = Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
  const usedDays = Math.max(0, Math.ceil(intervalMs / (24 * 60 * 60 * 1000)) - remainingDays);
  const originalAmountPaise = Number(row.amount_paise ?? 0);
  const canRefund = Boolean(row.payment_link_id && row.payment_id && originalAmountPaise > 0);
  const refundableBeforeFeePaise = canRefund
    ? Math.floor(originalAmountPaise * remainingMs / intervalMs)
    : 0;
  const feePaise = refundableBeforeFeePaise > 0
    ? Math.round(refundableBeforeFeePaise * 0.10)
    : 0;
  return {
    active,
    originalAmountPaise,
    usedDays,
    remainingDays,
    refundableBeforeFeePaise,
    feePaise,
    refundAmountPaise: Math.max(0, refundableBeforeFeePaise - feePaise),
    paymentLinkId: row.payment_link_id,
    paymentId: row.payment_id,
  };
}

async function cancellationRow(storeId: string, client: import('pg').PoolClient | typeof pool) {
  const result = await client.query<CancellationRow>(
    `SELECT sub.status,sub.cadence,sub.expires_at,
            sub.expires_at - CASE sub.cadence
              WHEN 'yearly' THEN interval '1 year' ELSE interval '1 month' END AS period_started_at,
            paid.id AS payment_link_id,paid.payment_id,paid.amount_paise
     FROM subscriptions sub
     LEFT JOIN LATERAL (
       SELECT id,payment_id,amount_paise FROM subscription_payment_links
       WHERE store_id = sub.store_id AND status = 'paid'
       ORDER BY paid_at DESC NULLS LAST,created_at DESC LIMIT 1
     ) paid ON true
     WHERE sub.store_id = $1`,
    [storeId],
  );
  return result.rows[0];
}

export async function getSubscriptionCancellationPreview(storeId: string): Promise<Record<string, unknown>> {
  const preview = cancellationPreview(await cancellationRow(storeId, pool));
  return {
    usedDays: preview.usedDays,
    remainingDays: preview.remainingDays,
    originalAmount: preview.originalAmountPaise / 100,
    refundableBeforeFee: preview.refundableBeforeFeePaise / 100,
    cancellationFee: preview.feePaise / 100,
    refundAmount: preview.refundAmountPaise / 100,
    refundFeePercent: 10,
  };
}

export async function cancelSubscriptionWithRefund(storeId: string): Promise<Record<string, unknown>> {
  const reservation = await inTransaction(async (client) => {
    const sub = await client.query<{ status: string }>(
      'SELECT status FROM subscriptions WHERE store_id = $1 FOR UPDATE', [storeId],
    );
    if (!sub.rowCount) throw new ApiError(404, 'SUBSCRIPTION_NOT_FOUND', 'Subscription was not found.');
    const existingRefund = await client.query<{
      id: string; payment_link_id: string | null; payment_id: string | null;
      idempotency_key: string; original_amount_paise: number; used_days: number;
      remaining_days: number; refund_amount_paise: number; fee_paise: number;
      status: string; updated_at: Date;
    }>(
      `SELECT id,payment_link_id,payment_id,idempotency_key,original_amount_paise,
              used_days,remaining_days,refund_amount_paise,fee_paise,status,updated_at
       FROM subscription_refunds WHERE store_id = $1
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [storeId],
    );
    const prior = existingRefund.rows[0];
    if (sub.rows[0]!.status === 'cancelled') {
      return { done: true as const, refund: prior ?? null };
    }
    if (prior?.status === 'processing' && Date.now() - prior.updated_at.getTime() < 5 * 60 * 1000) {
      throw new ApiError(409, 'REFUND_ALREADY_PROCESSING', 'The cancellation refund is already being processed.');
    }

    const preview = cancellationPreview(await cancellationRow(storeId, client));
    const noRefundNeeded = !preview.paymentLinkId || !preview.paymentId || preview.refundAmountPaise <= 0;
    if (noRefundNeeded) {
      if (prior && prior.status === 'failed') {
        await client.query(
          `UPDATE subscription_refunds SET status = 'not_required',updated_at = now()
           WHERE id = $1`, [prior.id],
        );
      }
      await client.query(
        `UPDATE subscriptions SET status = 'cancelled',updated_at = now(),pending_plan = NULL,pending_cadence = NULL
         WHERE store_id = $1`, [storeId],
      );
      return { done: true as const, refund: null };
    }

    const refund = prior && prior.payment_link_id === preview.paymentLinkId
      ? (await client.query(
        `UPDATE subscription_refunds
         SET status = 'processing',error_code = NULL,updated_at = now()
         WHERE id = $1
         RETURNING id,payment_id,idempotency_key,refund_amount_paise,fee_paise,used_days,remaining_days`,
        [prior.id],
      )).rows[0]
      : (await client.query(
        `INSERT INTO subscription_refunds
           (store_id,payment_link_id,payment_id,idempotency_key,original_amount_paise,
            used_days,remaining_days,refund_amount_paise,fee_paise,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'processing')
         RETURNING id,payment_id,idempotency_key,refund_amount_paise,fee_paise,used_days,remaining_days`,
        [storeId, preview.paymentLinkId, preview.paymentId, randomUUID(), preview.originalAmountPaise,
          preview.usedDays, preview.remainingDays, preview.refundAmountPaise, preview.feePaise],
      )).rows[0];
    return { done: false as const, refund };
  });

  if (reservation.done) {
    const refund = reservation.refund;
    return {
      status: 'cancelled',
      refundStatus: refund?.status ?? 'not_required',
      refundAmount: Number(refund?.refund_amount_paise ?? 0) / 100,
      cancellationFee: Number(refund?.fee_paise ?? 0) / 100,
    };
  }

  const refund = reservation.refund as {
    id: string; payment_id: string; idempotency_key: string;
    refund_amount_paise: number; fee_paise: number;
  };
  try {
    const providerRefund = await razorpayRequest(
      `/payments/${encodeURIComponent(refund.payment_id)}/refund`,
      'POST',
      {
        amount: Number(refund.refund_amount_paise),
        receipt: refund.idempotency_key,
        notes: { subscription_refund_id: refund.id },
      },
      { 'X-Refund-Idempotency': refund.idempotency_key },
    );
    if (typeof providerRefund.id !== 'string') {
      throw new ApiError(502, 'RAZORPAY_REFUND_INVALID_RESPONSE', 'Razorpay returned an invalid refund response.');
    }
    if (providerRefund.status === 'failed') {
      throw new ApiError(502, 'RAZORPAY_REFUND_FAILED', 'Razorpay could not process the refund. The subscription remains active; try again or contact support.');
    }
    const status = providerRefund.status === 'processed' ? 'processed' : 'pending';
    await inTransaction(async (client) => {
      await client.query(
        `UPDATE subscription_refunds SET refund_id = $2,status = $3,updated_at = now()
         WHERE id = $1`, [refund.id, providerRefund.id, status],
      );
      await client.query(
        `UPDATE subscriptions SET status = 'cancelled',updated_at = now(),pending_plan = NULL,pending_cadence = NULL
         WHERE store_id = $1`, [storeId],
      );
    });
    return {
      status: 'cancelled', refundStatus: status,
      refundAmount: Number(refund.refund_amount_paise) / 100,
      cancellationFee: Number(refund.fee_paise) / 100,
    };
  } catch (error) {
    await pool.query(
      `UPDATE subscription_refunds SET status = 'failed',error_code = $2,updated_at = now()
       WHERE id = $1`,
      [refund.id, error instanceof ApiError ? error.code : 'REFUND_REQUEST_FAILED'],
    );
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, 'SUBSCRIPTION_REFUND_FAILED', 'Could not start the cancellation refund. The subscription remains active; try again or contact support.');
  }
}

export async function getSubscriptionBillingHistory(storeId: string) {
  const result = await pool.query(
    `SELECT payment.id,payment.plan,payment.cadence,
            (payment.amount_paise / 100.0)::float8 AS amount,payment.status,
            payment.created_at AS "createdAt",payment.paid_at AS "paidAt",
            (refund.refund_amount_paise / 100.0)::float8 AS "refundAmount",
            (refund.fee_paise / 100.0)::float8 AS "cancellationFee",
            refund.status AS "refundStatus",refund.refund_id AS "refundId"
     FROM subscription_payment_links payment
     LEFT JOIN subscription_refunds refund ON refund.payment_link_id = payment.id
     WHERE payment.store_id = $1
     ORDER BY COALESCE(payment.paid_at,payment.created_at) DESC LIMIT 100`,
    [storeId],
  );
  return result.rows;
}

export async function createSubscriptionPaymentLink(
  storeId: string,
  plan: Plan,
  cadence: Cadence,
): Promise<{ paymentLinkId: string; paymentUrl: string; amount: number }> {
  requireRazorpayConfig();
  await cancelOpenSubscriptionPaymentLinks(storeId);
  const amount = Math.round(monthlyPrices[plan] * (cadence === 'yearly' ? 12 * 0.8 : 1) * 100);
  const referenceId = randomUUID().replaceAll('-', '');
  const link = await razorpayRequest('/payment_links', 'POST', {
    amount,
    currency: 'INR',
    accept_partial: false,
    reference_id: referenceId,
    description: `Kyro Retail ${plan} ${cadence} subscription`,
    expire_by: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    reminder_enable: false,
    notify: { sms: false, email: false },
    notes: { store_id: storeId, plan, cadence },
  });
  if (typeof link.id !== 'string' || typeof link.short_url !== 'string') {
    throw new ApiError(502, 'RAZORPAY_INVALID_RESPONSE', 'Razorpay returned an invalid payment link.');
  }
  try {
    await inTransaction(async (client) => {
      await client.query(
        `INSERT INTO subscription_payment_links
           (store_id,plan,cadence,amount_paise,razorpay_link_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [storeId, plan, cadence, amount, link.id],
      );
      await client.query(
        `INSERT INTO subscriptions (store_id,plan,cadence,status,pending_plan,pending_cadence)
         VALUES ($1,$2,$3,'pending_payment',$2,$3)
         ON CONFLICT (store_id) DO UPDATE
           SET pending_plan = EXCLUDED.pending_plan,
               pending_cadence = EXCLUDED.pending_cadence,
               updated_at = now()`,
        [storeId, plan, cadence],
      );
    });
  } catch (error) {
    try {
      await razorpayRequest(`/payment_links/${encodeURIComponent(link.id)}/cancel`, 'POST', {});
    } catch (cancelError) {
      console.error('Failed to cancel an unrecorded Razorpay payment link:', cancelError);
    }
    throw error;
  }
  return { paymentLinkId: link.id, paymentUrl: link.short_url, amount };
}

export async function cancelOpenSubscriptionPaymentLinks(storeId: string): Promise<void> {
  const openLinks = await pool.query<{ id: string; razorpay_link_id: string }>(
    `SELECT id,razorpay_link_id FROM subscription_payment_links
     WHERE store_id = $1 AND status = 'created'`,
    [storeId],
  );
  for (const payment of openLinks.rows) {
    const linkId = encodeURIComponent(payment.razorpay_link_id);
    const link = await razorpayRequest(`/payment_links/${linkId}`, 'GET');
    if (link.status === 'paid') {
      await activatePaidLink(payment.razorpay_link_id, null);
      continue;
    }
    if (link.status === 'created') {
      await razorpayRequest(`/payment_links/${linkId}/cancel`, 'POST', {});
    }
    await pool.query(
      `UPDATE subscription_payment_links
       SET status = CASE WHEN $2 = 'expired' THEN 'expired' ELSE 'cancelled' END
       WHERE id = $1 AND status = 'created'`,
      [payment.id, link.status],
    );
  }
}

async function activatePaidLink(linkId: string, paymentId: string | null): Promise<boolean> {
  const attempt = await pool.query<{
      id: string;
      store_id: string;
      plan: Plan;
      cadence: Cadence;
      amount_paise: number;
      status: string;
    }>(
      `SELECT id,store_id,plan,cadence,amount_paise,status
       FROM subscription_payment_links WHERE razorpay_link_id = $1`,
      [linkId],
    );
    const payment = attempt.rows[0];
    if (!payment || payment.status === 'cancelled') return false;
    if (payment.status === 'paid') return true;

    const link = await razorpayRequest(`/payment_links/${encodeURIComponent(linkId)}`, 'GET');
    if (
      link.status !== 'paid'
      || link.currency !== 'INR'
      || Number(link.amount) !== payment.amount_paise
      || Number(link.amount_paid) < payment.amount_paise
    ) {
      return false;
    }
    const resolvedPaymentId = paymentId
      ?? (Array.isArray(link.payments)
        ? (() => {
          const firstPayment = link.payments[0] as { payment_id?: unknown; id?: unknown } | undefined;
          return typeof firstPayment?.payment_id === 'string'
            ? firstPayment.payment_id
            : firstPayment?.id;
        })()
        : null);
  return inTransaction(async (client) => {
    const locked = await client.query<{ status: string }>(
      'SELECT status FROM subscription_payment_links WHERE id = $1 FOR UPDATE',
      [payment.id],
    );
    if (locked.rows[0]?.status === 'paid') return true;
    if (locked.rows[0]?.status !== 'created') return false;
    await client.query(
      `UPDATE subscription_payment_links
       SET status = 'paid',payment_id = $2,paid_at = now()
       WHERE id = $1 AND status = 'created'`,
      [payment.id, typeof resolvedPaymentId === 'string' ? resolvedPaymentId : null],
    );
    await client.query(
      `INSERT INTO subscriptions (store_id,plan,cadence,status,expires_at,pending_plan,pending_cadence)
       VALUES (
         $1,$2,$3,'active',
         now() + CASE $3 WHEN 'yearly' THEN interval '1 year' ELSE interval '1 month' END,
         NULL,NULL
       )
       ON CONFLICT (store_id) DO UPDATE SET
         plan = EXCLUDED.plan,
         cadence = EXCLUDED.cadence,
         status = 'active',
         expires_at = GREATEST(COALESCE(subscriptions.expires_at,now()),now())
           + CASE EXCLUDED.cadence WHEN 'yearly' THEN interval '1 year' ELSE interval '1 month' END,
         pending_plan = NULL,
         pending_cadence = NULL,
         updated_at = now()`,
      [payment.store_id, payment.plan, payment.cadence],
    );
    return true;
  });
}

export async function verifyLatestSubscriptionPayment(storeId: string): Promise<boolean> {
  const latest = await pool.query<{ razorpay_link_id: string }>(
    `SELECT razorpay_link_id FROM subscription_payment_links
     WHERE store_id = $1 AND status = 'created'
     ORDER BY created_at DESC LIMIT 1`,
    [storeId],
  );
  const linkId = latest.rows[0]?.razorpay_link_id;
  return linkId ? activatePaidLink(linkId, null) : false;
}

export function verifyRazorpayWebhookSignature(rawBody: Buffer, signature: string): boolean {
  if (!config.RAZORPAY_WEBHOOK_SECRET) return false;
  const expected = createHmac('sha256', config.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest();
  let received: Buffer;
  try {
    received = Buffer.from(signature, 'hex');
  } catch {
    return false;
  }
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export async function handlePaidPaymentLinkWebhook(
  linkId: string,
  paymentId: string | null,
): Promise<void> {
  await activatePaidLink(linkId, paymentId);
}
