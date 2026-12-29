import bcrypt from 'bcryptjs';
import cors from 'cors';
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { RedisRateLimitStore } from './rate-limit-store.js';
import helmet from 'helmet';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { authenticate, asyncRoute, ApiError, createInviteCode, createRefreshToken, hashInvite, issueToken, normalizeLoginIdentifier, requireRoles, type AuthRequest, type Role } from './auth.js';
import { createStoreBackup, getStoreSnapshot, restoreStoreBackup } from './backups.js';
import { cachedStoreValue, redisClient } from './cache.js';
import { config, corsOrigins, r2Enabled, superAdminEmails } from './config.js';
import { inTransaction, pool } from './db.js';
import { deleteImage, uploadImage, type ImageContentType } from './r2.js';
import { publishStoreNotification } from './realtime.js';
import { sendWhatsAppNotification } from './whatsapp.js';
import { cancelOpenSubscriptionPaymentLinks, cancelSubscriptionWithRefund, createSubscriptionPaymentLink, getSubscriptionBillingHistory, getSubscriptionCancellationPreview, handlePaidPaymentLinkWebhook, verifyLatestSubscriptionPayment, verifyRazorpayWebhookSignature } from './subscriptions.js';

const app = express();
app.set('trust proxy', config.TRUST_PROXY_HOPS);
const rateLimitStore = (prefix: string) => config.NODE_ENV === 'production'
  ? new RedisRateLimitStore(prefix)
  : undefined;
const allowedSettings = new Set([
  'profile', 'business', 'taxes', 'payment-methods', 'receipt-invoice',
  'notifications', 'appearance', 'roles',
]);
const roleEnum = z.enum(['Manager', 'Cashier']);
const paymentEnum = z.enum(['Cash', 'UPI', 'Card', 'Other', 'Credit']);

function isLocalNonProductionOrigin(origin: string): boolean {
  if (config.NODE_ENV === 'production') return false;

  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (
      !origin
      || (corsOrigins.length === 0 && config.NODE_ENV === 'development')
      || corsOrigins.includes(origin)
      || isLocalNonProductionOrigin(origin)
    ) {
      callback(null, true);
      return;
    }
    callback(new ApiError(403, 'ORIGIN_NOT_ALLOWED', 'This application origin is not allowed.'));
  },
}));
app.use(express.json({
  limit: '1mb',
  verify(req, _res, buffer) {
    (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
  },
}));
app.use('/api/v1/auth', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: rateLimitStore('auth'),
}));
app.use('/api/v1', rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  store: rateLimitStore('api'),
}));

function body<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
  }
  return result.data;
}

function auth(req: AuthRequest) {
  if (!req.auth) throw new ApiError(401, 'AUTH_REQUIRED', 'Sign in to continue.');
  return req.auth;
}

function scannerToken(req: Request): string {
  const header = req.header('authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7) : '';
  if (token.length < 40 || token.length > 64) {
    throw new ApiError(401, 'SCANNER_AUTH_REQUIRED', 'Pair this scanner with the POS before scanning.');
  }
  return token;
}

function response(res: Response, data: unknown, status = 200): void {
  res.status(status).json({ data });
}

function money(value: string | number): number {
  return Number(value);
}

function csvCell(value: unknown): string {
  const raw = String(value ?? '');
  // Keep spreadsheet formula markers in customer-controlled exports inert.
  const text = /^[\u0000-\u0020]*[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return `"${text.replaceAll('"', '""')}"`;
}

function sendCsv(res: Response, filename: string, headers: string[], rows: unknown[][]): void {
  const content = [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
  res.setHeader('content-type', 'text/csv; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="${filename}"`);
  res.send(`\uFEFF${content}`);
}

type ProductImageContentType = 'image/jpeg' | 'image/png' | 'image/webp';

function productImagePath(id: string): string {
  return `/api/v1/public/products/${id}/image`;
}

function storeLogoPath(id: string): string {
  return `/api/v1/public/stores/${id}/logo`;
}

function isSupportedProductImage(data: Buffer, contentType: ProductImageContentType): boolean {
  if (contentType === 'image/png') {
    return data.length >= 8
      && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (contentType === 'image/jpeg') {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  return data.length >= 12
    && data.toString('ascii', 0, 4) === 'RIFF'
    && data.toString('ascii', 8, 12) === 'WEBP';
}

app.get('/api/v1/health', (_req, res) => response(res, { status: 'ok' }));
app.get('/api/v1/ready', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  await redisClient.ping();
  response(res, { status: 'ready', database: 'connected', cache: 'connected' });
}));
app.get('/api/v1/public/products/:id/image', asyncRoute(async (req, res) => {
  const id = body(z.string().uuid(), req.params.id);
  const result = await pool.query<{
    content_type: ProductImageContentType; image_data: Buffer | null; image_url: string | null;
  }>(
    `SELECT pi.content_type,pi.image_data,pi.image_url
     FROM product_images pi JOIN products p ON p.id = pi.product_id
     WHERE pi.product_id = $1 AND p.active = true`,
    [id],
  );
  if (!result.rowCount) throw new ApiError(404, 'PRODUCT_IMAGE_NOT_FOUND', 'Product image was not found.');
  if (result.rows[0]!.image_url) {
    res.redirect(302, result.rows[0]!.image_url);
    return;
  }
  if (!result.rows[0]!.image_data) throw new ApiError(404, 'PRODUCT_IMAGE_NOT_FOUND', 'Product image was not found.');
  res.setHeader('content-type', result.rows[0]!.content_type);
  res.setHeader('cache-control', 'public, max-age=3600');
  res.setHeader('x-content-type-options', 'nosniff');
  res.send(result.rows[0]!.image_data);
}));
app.get('/api/v1/public/stores/:id/logo', asyncRoute(async (req, res) => {
  const id = body(z.string().uuid(), req.params.id);
  const result = await pool.query<{
    content_type: ProductImageContentType; image_data: Buffer | null; image_url: string | null;
  }>(
    `SELECT content_type,image_data,image_url FROM store_logos WHERE store_id = $1`,
    [id],
  );
  if (!result.rowCount) throw new ApiError(404, 'STORE_LOGO_NOT_FOUND', 'Store logo was not found.');
  if (result.rows[0]!.image_url) {
    res.redirect(302, result.rows[0]!.image_url);
    return;
  }
  if (!result.rows[0]!.image_data) throw new ApiError(404, 'STORE_LOGO_NOT_FOUND', 'Store logo was not found.');
  res.setHeader('content-type', result.rows[0]!.content_type);
  res.setHeader('cache-control', 'public, max-age=3600');
  res.setHeader('x-content-type-options', 'nosniff');
  res.send(result.rows[0]!.image_data);
}));

const registerSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  phone: z.string().trim().min(7).max(20),
  password: z.string().min(8).max(128),
  storeName: z.string().trim().max(160).default(''),
  inviteCode: z.string().min(32).optional(),
}).refine((value) => value.inviteCode !== undefined || value.storeName.length >= 2, {
  path: ['storeName'],
  message: 'A store name is required when registering a new store.',
});

app.post('/api/v1/auth/register', asyncRoute(async (req, res) => {
  const input = body(registerSchema, req.body);
  const passwordHash = await bcrypt.hash(input.password, 12);
  const refreshToken = createRefreshToken();
  const created = await inTransaction(async (client) => {
    const duplicate = await client.query('SELECT 1 FROM users WHERE email = $1', [input.email]);
    if (duplicate.rowCount) throw new ApiError(409, 'EMAIL_IN_USE', 'An account with this email already exists.');

    const user = await client.query<{ id: string; full_name: string; email: string; phone: string }>(
      `INSERT INTO users (full_name, email, phone, password_hash)
       VALUES ($1, $2, $3, $4) RETURNING id, full_name, email, phone`,
      [input.fullName, input.email, input.phone, passwordHash],
    );
    let storeId: string;
    let role: Role;
    if (input.inviteCode) {
      const invite = await client.query<{ store_id: string; role: Role }>(
        `SELECT store_id, role FROM staff_invites
         WHERE token_hash = $1 AND email = $2 AND expires_at > now()
         FOR UPDATE`,
        [hashInvite(input.inviteCode), input.email],
      );
      if (!invite.rowCount) throw new ApiError(400, 'INVITE_INVALID', 'The staff invitation is invalid or expired.');
      storeId = invite.rows[0]!.store_id;
      role = invite.rows[0]!.role;
      await client.query(
        'INSERT INTO memberships (user_id, store_id, role) VALUES ($1, $2, $3)',
        [user.rows[0]!.id, storeId, role],
      );
      await client.query('DELETE FROM staff_invites WHERE token_hash = $1', [hashInvite(input.inviteCode)]);
    } else {
      const store = await client.query<{ id: string }>(
        'INSERT INTO stores (name, phone, email) VALUES ($1, $2, $3) RETURNING id',
        [input.storeName, input.phone, input.email],
      );
      storeId = store.rows[0]!.id;
      role = 'Owner';
      await client.query(
        'INSERT INTO memberships (user_id, store_id, role) VALUES ($1, $2, $3)',
        [user.rows[0]!.id, storeId, role],
      );
      await client.query(
        `INSERT INTO subscriptions (store_id,status,expires_at)
         SELECT $1,'trial',now() + make_interval(days => free_trial_days)
         FROM platform_settings WHERE id = 1`,
        [storeId],
      );
      await client.query(
        `INSERT INTO store_settings (store_id, section, settings)
         VALUES ($1, 'backup', '{"autoEnabled":true,"frequency":"Daily"}'::jsonb)`,
        [storeId],
      );
    }
    const store = await client.query('SELECT * FROM stores WHERE id = $1', [storeId]);
    await client.query(
      `INSERT INTO refresh_tokens (token_hash,user_id,store_id,expires_at)
       VALUES ($1,$2,$3,now() + interval '30 days')`,
      [hashInvite(refreshToken), user.rows[0]!.id, storeId],
    );
    return { user: user.rows[0]!, store: store.rows[0]!, role };
  });

  response(res, {
    token: issueToken({ userId: created.user.id, storeId: created.store.id }),
    refreshToken,
    user: created.user,
    store: created.store,
    role: created.role,
  }, 201);
}));

app.post('/api/v1/auth/login', asyncRoute(async (req, res) => {
  const input = body(z.object({
    identifier: z.string().trim().min(1).max(254).optional(),
    email: z.string().trim().min(1).max(254).optional(),
    phone: z.string().trim().min(1).max(254).optional(),
    password: z.string().min(1).max(128),
  }).refine(
    (value) => [value.identifier, value.email, value.phone].filter((item) => item !== undefined).length === 1,
    'Provide exactly one email or phone number.',
  ), req.body);
  const rawIdentifier = input.identifier ?? input.email ?? input.phone;
  if (!rawIdentifier) {
    throw new ApiError(400, 'INVALID_LOGIN_IDENTIFIER', 'Enter your email or mobile number.');
  }
  const identifier = normalizeLoginIdentifier(rawIdentifier);
  if (!identifier) {
    throw new ApiError(400, 'INVALID_LOGIN_IDENTIFIER', 'Enter a valid email or mobile number.');
  }
  const lookup = identifier.kind === 'email'
    ? 'lower(u.email) = $1'
    : "regexp_replace(u.phone, '[^0-9]', '', 'g') = ANY($1::text[])";
  const result = await pool.query<{
    id: string; full_name: string; email: string; phone: string; password_hash: string;
    store_id: string; role: Role;
  }>(
    `SELECT u.id, u.full_name, u.email, u.phone, u.password_hash,
            active_membership.store_id, active_membership.role
     FROM users u
     JOIN LATERAL (
       SELECT active_membership.store_id, active_membership.role
       FROM memberships active_membership
       WHERE active_membership.user_id = u.id AND active_membership.active = true
       ORDER BY active_membership.created_at
       LIMIT 1
     ) active_membership ON true
     WHERE ${lookup}
     LIMIT 2`,
    [identifier.kind === 'email' ? identifier.value : identifier.values],
  );
  const uniqueUsers = [...new Map(result.rows.map((row) => [row.id, row])).values()];
  if (uniqueUsers.length !== 1) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or phone number and password are incorrect.');
  }
  const user = uniqueUsers[0]!;
  if (!user || !(await bcrypt.compare(input.password, user.password_hash))) {
    throw new ApiError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect.');
  }
  const store = await pool.query('SELECT * FROM stores WHERE id = $1', [user.store_id]);
  const refreshToken = createRefreshToken();
  await pool.query(
    `INSERT INTO refresh_tokens (token_hash,user_id,store_id,expires_at)
     VALUES ($1,$2,$3,now() + interval '30 days')`,
    [hashInvite(refreshToken), user.id, user.store_id],
  );
  response(res, {
    token: issueToken({ userId: user.id, storeId: user.store_id }),
    refreshToken,
    user: { id: user.id, fullName: user.full_name, email: user.email, phone: user.phone },
    store: store.rows[0],
    role: user.role,
  });
}));

app.get('/api/v1/auth/me', authenticate, asyncRoute(async (req, res) => {
  const { userId, storeId, role } = auth(req);
  const result = await pool.query(
    `SELECT u.id, u.full_name AS "fullName", u.email, u.phone,
            s.id AS "storeId", s.name AS "storeName", m.role
     FROM users u JOIN memberships m ON m.user_id = u.id
     JOIN stores s ON s.id = m.store_id
     WHERE u.id = $1 AND s.id = $2 AND m.active = true`,
    [userId, storeId],
  );
  response(res, { ...result.rows[0], role });
}));

app.post('/api/v1/auth/refresh', asyncRoute(async (req, res) => {
  const input = body(z.object({ refreshToken: z.string().min(32).max(256) }), req.body);
  const nextRefreshToken = createRefreshToken();
  const session = await inTransaction(async (client) => {
    const current = await client.query<{ user_id: string; store_id: string }>(
      `SELECT user_id,store_id FROM refresh_tokens
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
       FOR UPDATE`,
      [hashInvite(input.refreshToken)],
    );
    if (!current.rowCount) {
      throw new ApiError(401, 'REFRESH_TOKEN_INVALID', 'Your session has expired. Sign in again.');
    }
    const { user_id: userId, store_id: storeId } = current.rows[0]!;
    const membership = await client.query(
      'SELECT 1 FROM memberships WHERE user_id = $1 AND store_id = $2 AND active = true',
      [userId, storeId],
    );
    if (!membership.rowCount) {
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1',
        [hashInvite(input.refreshToken)],
      );
      return { revoked: true as const };
    }
    await client.query(
      'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1',
      [hashInvite(input.refreshToken)],
    );
    await client.query(
      `INSERT INTO refresh_tokens (token_hash,user_id,store_id,expires_at)
       VALUES ($1,$2,$3,now() + interval '30 days')`,
      [hashInvite(nextRefreshToken), userId, storeId],
    );
    return { userId, storeId, revoked: false as const };
  });
  if (session.revoked) {
    throw new ApiError(403, 'STORE_ACCESS_REVOKED', 'You no longer have access to this store.');
  }
  response(res, {
    token: issueToken(session),
    refreshToken: nextRefreshToken,
  });
}));

app.post('/api/v1/auth/logout', asyncRoute(async (req, res) => {
  const input = body(z.object({ refreshToken: z.string().min(32).max(256) }), req.body);
  await pool.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
    [hashInvite(input.refreshToken)],
  );
  response(res, { signedOut: true });
}));

app.post('/api/v1/scanner/pair', rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: rateLimitStore('scanner-pair'),
}), asyncRoute(async (req, res) => {
  const input = body(z.object({
    pairingToken: z.string().min(40).max(64),
  }), req.body);
  const scannerToken = createInviteCode();
  const result = await pool.query<{ id: string }>(
    `UPDATE scanner_sessions
     SET pairing_token_hash = NULL,
         scanner_token_hash = $2,
         paired_at = now()
     WHERE pairing_token_hash = $1
       AND pairing_expires_at > now()
       AND expires_at > now()
       AND scanner_token_hash IS NULL
       AND EXISTS (
         SELECT 1 FROM subscriptions s
         WHERE s.store_id = scanner_sessions.store_id
           AND s.status = 'active' AND s.expires_at > now()
       )
     RETURNING id`,
    [hashInvite(input.pairingToken), hashInvite(scannerToken)],
  );
  if (!result.rowCount) {
    throw new ApiError(401, 'PAIRING_TOKEN_INVALID', 'This pairing QR is invalid or expired. Create a new QR on the POS.');
  }
  response(res, { sessionId: result.rows[0]!.id, scannerToken });
}));

app.post('/api/v1/scanner/sessions/:id/scans', rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  store: rateLimitStore('scanner-scans'),
}), asyncRoute(async (req, res) => {
  const sessionId = body(z.uuid(), req.params.id);
  const token = scannerToken(req);
  const input = body(z.object({
    barcode: z.string().trim().min(1).max(160),
  }), req.body);
  const result = await pool.query(
    `INSERT INTO scanner_scans (session_id, barcode)
     SELECT ss.id, $3
     FROM scanner_sessions ss
     JOIN subscriptions sub ON sub.store_id = ss.store_id
     WHERE ss.id = $1 AND ss.scanner_token_hash = $2 AND ss.expires_at > now()
       AND sub.status = 'active' AND sub.expires_at > now()
     RETURNING id`,
    [sessionId, hashInvite(token), input.barcode],
  );
  if (!result.rowCount) {
    throw new ApiError(401, 'SCANNER_SESSION_INVALID', 'This scanner session has expired or was closed. Pair the scanner again.');
  }
  response(res, { accepted: true }, 202);
}));

app.get('/api/v1/scanner/sessions/:id/status', asyncRoute(async (req, res) => {
  const sessionId = body(z.uuid(), req.params.id);
  const token = scannerToken(req);
  const session = await pool.query(
    `SELECT 1 FROM scanner_sessions ss
     JOIN subscriptions sub ON sub.store_id = ss.store_id
     WHERE ss.id = $1 AND ss.scanner_token_hash = $2 AND ss.expires_at > now()
       AND sub.status = 'active' AND sub.expires_at > now()`,
    [sessionId, hashInvite(token)],
  );
  if (!session.rowCount) {
    throw new ApiError(401, 'SCANNER_SESSION_INVALID', 'This scanner session has expired or was closed. Pair the scanner again.');
  }
  response(res, { active: true });
}));

app.delete('/api/v1/scanner/sessions/:id/mobile', asyncRoute(async (req, res) => {
  const sessionId = body(z.uuid(), req.params.id);
  const token = scannerToken(req);
  const result = await pool.query(
    `UPDATE scanner_sessions
     SET scanner_token_hash = NULL, paired_at = NULL, pairing_expires_at = now()
     WHERE id = $1 AND scanner_token_hash = $2 AND expires_at > now()`,
    [sessionId, hashInvite(token)],
  );
  if (!result.rowCount) {
    throw new ApiError(401, 'SCANNER_SESSION_INVALID', 'This scanner session has expired or was closed.');
  }
  response(res, { disconnected: true });
}));

app.post('/api/v1/webhooks/razorpay', asyncRoute(async (req, res) => {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  const signature = req.header('x-razorpay-signature') ?? '';
  if (!rawBody || !verifyRazorpayWebhookSignature(rawBody, signature)) {
    throw new ApiError(401, 'RAZORPAY_WEBHOOK_SIGNATURE_INVALID', 'The Razorpay webhook signature is invalid.');
  }
  const payload = req.body as {
    event?: unknown;
    payload?: {
      payment_link?: { entity?: { id?: unknown } };
      payment?: { entity?: { id?: unknown } };
      refund?: { entity?: { id?: unknown; status?: unknown } };
    };
  };
  if (payload.event === 'payment_link.paid') {
    const linkId = payload.payload?.payment_link?.entity?.id;
    const paymentId = payload.payload?.payment?.entity?.id;
    if (typeof linkId === 'string') {
      await handlePaidPaymentLinkWebhook(
        linkId,
        typeof paymentId === 'string' ? paymentId : null,
      );
    }
  } else if (payload.event === 'refund.processed' || payload.event === 'refund.failed' || payload.event === 'refund.reversed') {
    const refundId = payload.payload?.refund?.entity?.id;
    if (typeof refundId === 'string') {
      const status = payload.event === 'refund.processed' ? 'processed' : 'failed';
      await pool.query(
        `UPDATE subscription_refunds SET status = $2,updated_at = now()
         WHERE refund_id = $1 AND status <> 'processed'`,
        [refundId, status],
      );
    }
  }
  response(res, { received: true });
}));

app.use('/api/v1', authenticate);
app.use('/api/v1', async (req, _res, next) => {
  if (req.path.startsWith('/public/') || req.path === '/subscription' || req.path.startsWith('/subscription/')
    || req.path.startsWith('/super-admin/')) {
    next();
    return;
  }
  try {
    const { storeId } = auth(req as AuthRequest);
    const result = await pool.query<{ status: string; expires_at: Date | null }>(
      'SELECT status,expires_at FROM subscriptions WHERE store_id = $1',
      [storeId],
    );
    const subscription = result.rows[0];
    const paidAndCurrent = subscription?.status === 'active'
      && subscription.expires_at !== null
      && subscription.expires_at.getTime() > Date.now();
    const trialAndCurrent = subscription?.status === 'trial'
      && subscription.expires_at !== null
      && subscription.expires_at.getTime() > Date.now();
    if (!paidAndCurrent && !trialAndCurrent) {
      next(new ApiError(
        402,
        'SUBSCRIPTION_REQUIRED',
        'Your plan is expired or inactive. Choose a plan and complete Razorpay payment to continue.',
      ));
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
});

app.post('/api/v1/scanner/sessions', asyncRoute(async (req, res) => {
  const { storeId, userId } = auth(req);
  const pairingToken = createInviteCode();
  const result = await pool.query<{ id: string; expires_at: Date; pairing_expires_at: Date }>(
    `WITH expired AS (
       DELETE FROM scanner_sessions
       WHERE expires_at <= now()
       RETURNING id
     )
     INSERT INTO scanner_sessions (
       store_id, user_id, pairing_token_hash, pairing_expires_at, expires_at
     )
     VALUES ($1, $2, $3, now() + interval '3 minutes', now() + interval '24 hours')
     RETURNING id, expires_at, pairing_expires_at`,
    [storeId, userId, hashInvite(pairingToken)],
  );
  const session = result.rows[0]!;
  response(res, {
    id: session.id,
    pairingToken,
    expiresAt: session.expires_at,
    pairingExpiresAt: session.pairing_expires_at,
  }, 201);
}));

app.get('/api/v1/scanner/sessions/:id/scans', asyncRoute(async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  const { storeId, userId } = auth(req);
  const sessionId = body(z.uuid(), req.params.id);
  const after = body(z.string().regex(/^\d{1,19}$/).default('0'), req.query.after);
  const session = await pool.query<{ paired: boolean }>(
    `SELECT scanner_token_hash IS NOT NULL AS paired
     FROM scanner_sessions
     WHERE id = $1 AND store_id = $2 AND user_id = $3 AND expires_at > now()`,
    [sessionId, storeId, userId],
  );
  if (!session.rowCount) {
    throw new ApiError(404, 'SCANNER_SESSION_NOT_FOUND', 'This POS scanner session has expired or was closed.');
  }
  const scans = await pool.query<{ id: string; barcode: string; created_at: Date }>(
    `SELECT id::text AS id, barcode, created_at
     FROM scanner_scans
     WHERE session_id = $1 AND id > $2::bigint
     ORDER BY id
     LIMIT 100`,
    [sessionId, after],
  );
  response(res, {
    paired: session.rows[0]!.paired,
    scans: scans.rows.map((scan) => ({
      id: scan.id,
      barcode: scan.barcode,
      createdAt: scan.created_at,
    })),
  });
}));

app.delete('/api/v1/scanner/sessions/:id', asyncRoute(async (req, res) => {
  const { storeId, userId } = auth(req);
  const sessionId = body(z.uuid(), req.params.id);
  const result = await pool.query(
    'DELETE FROM scanner_sessions WHERE id = $1 AND store_id = $2 AND user_id = $3',
    [sessionId, storeId, userId],
  );
  response(res, { closed: Boolean(result.rowCount) });
}));

app.get('/api/v1/store', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query(
    `SELECT id,name,business_type AS "businessType",phone,email,address,city,state,
            postal_code AS "postalCode",currency,created_at AS "createdAt",updated_at AS "updatedAt"
     FROM stores WHERE id = $1`,
    [storeId],
  );
  response(res, result.rows[0]);
}));

app.patch('/api/v1/store', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const input = body(z.object({
    name: z.string().trim().min(2).max(160).optional(),
    businessType: z.string().trim().min(2).max(120).optional(),
    phone: z.string().trim().max(20).optional(),
    email: z.string().trim().max(254).refine((value) => value === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value), 'Enter a valid email address.').optional(),
    address: z.string().trim().max(500).optional(),
    city: z.string().trim().max(120).optional(),
    state: z.string().trim().max(120).optional(),
    postalCode: z.string().trim().max(20).optional(),
    currency: z.enum(['INR', 'BDT', 'USD']).optional(),
  }).refine((value) => Object.keys(value).length > 0, 'At least one field is required.'), req.body);
  const names: Record<string, string> = {
    name: 'name', businessType: 'business_type', phone: 'phone', email: 'email',
    address: 'address', city: 'city', state: 'state', postalCode: 'postal_code', currency: 'currency',
  };
  const entries = Object.entries(input);
  const params: unknown[] = [storeId];
  const updates = entries.map(([key, value], index) => {
    params.push(value);
    return `${names[key]} = $${index + 2}`;
  });
  const result = await pool.query(
    `UPDATE stores SET ${updates.join(', ')}, updated_at = now()
     WHERE id = $1 RETURNING *`,
    params,
  );
  response(res, result.rows[0]);
}));

app.get('/api/v1/store/logo', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query<{ updated_at: Date; image_url: string | null }>(
    'SELECT updated_at,image_url FROM store_logos WHERE store_id = $1',
    [storeId],
  );
  response(res, {
    imageUrl: result.rowCount
      ? result.rows[0]!.image_url
        ?? `${storeLogoPath(storeId)}?v=${result.rows[0]!.updated_at.getTime()}`
      : null,
  });
}));

app.put(
  '/api/v1/store/logo',
  requireRoles('Owner', 'Manager'),
  express.raw({ type: 'image/*', limit: '5mb' }),
  asyncRoute(async (req, res) => {
    const { storeId } = auth(req);
    const contentType = req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (
      contentType !== 'image/jpeg'
      && contentType !== 'image/png'
      && contentType !== 'image/webp'
    ) {
      throw new ApiError(415, 'UNSUPPORTED_IMAGE_TYPE', 'Choose a JPEG, PNG, or WebP image.');
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new ApiError(400, 'INVALID_IMAGE', 'The selected image is empty.');
    }
    if (!isSupportedProductImage(req.body, contentType)) {
      throw new ApiError(400, 'INVALID_IMAGE', 'The selected file is not a valid image of that type.');
    }

    const uploaded = r2Enabled
      ? await uploadImage('store-logos', storeId, req.body, contentType as ImageContentType)
      : null;
    const result = await pool.query<{ updated_at: Date }>(
      `INSERT INTO store_logos (store_id,content_type,image_data,image_url,object_key)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (store_id) DO UPDATE
       SET content_type = EXCLUDED.content_type,image_data = EXCLUDED.image_data,
           image_url = EXCLUDED.image_url,object_key = EXCLUDED.object_key,updated_at = now()
       RETURNING updated_at`,
      [storeId, contentType, uploaded ? null : req.body, uploaded?.imageUrl ?? null, uploaded?.objectKey ?? null],
    );
    response(res, {
      imageUrl: uploaded?.imageUrl ?? `${storeLogoPath(storeId)}?v=${result.rows[0]!.updated_at.getTime()}`,
    });
  }),
);

app.delete('/api/v1/store/logo', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const stored = await pool.query<{ object_key: string | null }>(
    'SELECT object_key FROM store_logos WHERE store_id = $1', [storeId],
  );
  await pool.query('DELETE FROM store_logos WHERE store_id = $1', [storeId]);
  await deleteImage(stored.rows[0]?.object_key);
  response(res, { deleted: true });
}));

const productSchema = z.object({
  name: z.string().trim().min(1).max(180),
  sku: z.string().trim().min(1).max(80),
  barcode: z.string().trim().max(80).default(''),
  category: z.string().trim().min(1).max(100),
  unit: z.string().trim().min(1).max(30),
  cost: z.number().finite().min(0),
  price: z.number().finite().min(0),
  stock: z.number().finite().min(0).default(0),
  lowStock: z.number().finite().min(0).default(10),
  imageUrl: z.string().url().max(2048).nullable().optional(),
});
const productPatchSchema = productSchema.partial().omit({ stock: true }).refine((value) => Object.keys(value).length > 0, 'At least one field is required.');

app.get('/api/v1/products', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const term = z.string().trim().max(100).optional().parse(req.query.search);
  const products = await cachedStoreValue(storeId, `products:${term ?? ''}`, 30, async () => {
    const result = await pool.query(
      `SELECT id, name, sku, barcode, category, unit, cost::float8 AS cost,
            price::float8 AS price, stock::float8 AS stock,
            low_stock::float8 AS "lowStock",
            CASE WHEN EXISTS (
              SELECT 1 FROM product_images pi WHERE pi.product_id = p.id
            ) THEN COALESCE((SELECT pi.image_url FROM product_images pi WHERE pi.product_id = p.id),
              '/api/v1/public/products/' || p.id::text || '/image?v=' || (
                SELECT (extract(epoch FROM pi.updated_at) * 1000)::bigint::text
                FROM product_images pi WHERE pi.product_id = p.id
              ))
            ELSE p.image_url END AS "imageUrl",
            active
     FROM products p
     WHERE store_id = $1 AND active = true
       AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%' OR sku ILIKE '%' || $2 || '%' OR barcode ILIKE '%' || $2 || '%')
     ORDER BY name`,
      [storeId, term || null],
    );
    return result.rows;
  });
  response(res, products);
}));

app.put(
  '/api/v1/products/:id/image',
  requireRoles('Owner', 'Manager'),
  express.raw({ type: 'image/*', limit: '5mb' }),
  asyncRoute(async (req, res) => {
    const { storeId } = auth(req);
    const id = body(z.string().uuid(), req.params.id);
    const contentType = req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (
      contentType !== 'image/jpeg'
      && contentType !== 'image/png'
      && contentType !== 'image/webp'
    ) {
      throw new ApiError(415, 'UNSUPPORTED_IMAGE_TYPE', 'Choose a JPEG, PNG, or WebP image.');
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new ApiError(400, 'INVALID_IMAGE', 'The selected image is empty.');
    }
    if (!isSupportedProductImage(req.body, contentType)) {
      throw new ApiError(400, 'INVALID_IMAGE', 'The selected file is not a valid image of that type.');
    }

    const product = await pool.query(
      'SELECT id FROM products WHERE id = $1 AND store_id = $2 AND active = true',
      [id, storeId],
    );
    if (!product.rowCount) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
    const uploaded = r2Enabled
      ? await uploadImage('product-images', `${storeId}/${id}`, req.body, contentType as ImageContentType)
      : null;
    try {
      const imageVersion = await inTransaction(async (client) => {
        const lockedProduct = await client.query(
          'SELECT id FROM products WHERE id = $1 AND store_id = $2 AND active = true FOR UPDATE',
          [id, storeId],
        );
        if (!lockedProduct.rowCount) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
        const image = await client.query<{ updated_at: Date }>(
          `INSERT INTO product_images (product_id,store_id,content_type,image_data,image_url,object_key)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (product_id) DO UPDATE
           SET content_type = EXCLUDED.content_type,image_data = EXCLUDED.image_data,
               image_url = EXCLUDED.image_url,object_key = EXCLUDED.object_key,updated_at = now()
           RETURNING updated_at`,
          [id, storeId, contentType, uploaded ? null : req.body, uploaded?.imageUrl ?? null, uploaded?.objectKey ?? null],
        );
        await client.query('UPDATE products SET image_url = $3,updated_at = now() WHERE id = $1 AND store_id = $2',
          [id, storeId, uploaded?.imageUrl ?? null]);
        return image.rows[0]!.updated_at.getTime();
      });
      response(res, { imageUrl: uploaded?.imageUrl ?? `${productImagePath(id)}?v=${imageVersion}` });
    } catch (error) {
      if (uploaded) await deleteImage(uploaded.objectKey).catch(() => undefined);
      throw error;
    }
  }),
);

app.delete('/api/v1/products/:id/image', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const id = body(z.string().uuid(), req.params.id);
  const oldObjectKey = await inTransaction(async (client) => {
    const product = await client.query(
      'SELECT id FROM products WHERE id = $1 AND store_id = $2 AND active = true FOR UPDATE',
      [id, storeId],
    );
    if (!product.rowCount) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
    const image = await client.query<{ object_key: string | null }>(
      'SELECT object_key FROM product_images WHERE product_id = $1 AND store_id = $2 FOR UPDATE', [id, storeId],
    );
    await client.query('DELETE FROM product_images WHERE product_id = $1 AND store_id = $2', [id, storeId]);
    await client.query(
      'UPDATE products SET image_url = NULL,updated_at = now() WHERE id = $1 AND store_id = $2',
      [id, storeId],
    );
    return image.rows[0]?.object_key;
  });
  await deleteImage(oldObjectKey);
  response(res, { deleted: true });
}));

app.post('/api/v1/products', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId, userId } = auth(req);
  const input = body(productSchema, req.body);
  const result = await inTransaction(async (client) => {
    const product = await client.query(
      `INSERT INTO products
       (store_id,name,sku,barcode,category,unit,cost,price,stock,low_stock,image_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING id,name,sku,barcode,category,unit,cost::float8 AS cost,price::float8 AS price,
                 stock::float8 AS stock,low_stock::float8 AS "lowStock",image_url AS "imageUrl",active`,
      [storeId, input.name, input.sku, input.barcode, input.category, input.unit, input.cost,
        input.price, input.stock, input.lowStock, input.imageUrl ?? null],
    );
    if (input.stock > 0) {
      await client.query(
        `INSERT INTO stock_movements (store_id,product_id,user_id,movement_type,quantity,reason)
         VALUES ($1,$2,$3,'Opening',$4,'Opening stock')`,
        [storeId, product.rows[0]!.id, userId, input.stock],
      );
    }
    return product.rows[0];
  });
  response(res, result, 201);
}));

app.patch('/api/v1/products/:id', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const input = body(productPatchSchema, req.body);
  const columns: Record<string, string> = {
    name: 'name', sku: 'sku', barcode: 'barcode', category: 'category', unit: 'unit',
    cost: 'cost', price: 'price', lowStock: 'low_stock', imageUrl: 'image_url',
  };
  const values: unknown[] = [req.params.id, storeId];
  const sets = Object.entries(input).map(([key, value], i) => {
    values.push(value);
    return `${columns[key]} = $${i + 3}`;
  });
  const result = await pool.query(
    `UPDATE products SET ${sets.join(', ')}, updated_at = now()
     WHERE id = $1 AND store_id = $2 AND active = true
     RETURNING id,name,sku,barcode,category,unit,cost::float8 AS cost,price::float8 AS price,
               stock::float8 AS stock,low_stock::float8 AS "lowStock",image_url AS "imageUrl",active`,
    values,
  );
  if (!result.rowCount) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
  response(res, result.rows[0]);
}));

app.delete('/api/v1/products/:id', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query(
    'UPDATE products SET active = false, updated_at = now() WHERE id = $1 AND store_id = $2 AND active RETURNING id',
    [req.params.id, storeId],
  );
  if (!result.rowCount) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
  response(res, { deleted: true });
}));

app.post('/api/v1/products/:id/stock', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId, userId } = auth(req);
  const input = body(z.object({
    direction: z.enum(['in', 'out']),
    quantity: z.number().finite().positive().max(1_000_000_000),
    reason: z.string().trim().max(240).default('Manual adjustment'),
  }), req.body);
  const product = await inTransaction(async (client) => {
    const selected = await client.query<{ stock: string }>(
      'SELECT stock::text FROM products WHERE id = $1 AND store_id = $2 AND active = true FOR UPDATE',
      [req.params.id, storeId],
    );
    if (!selected.rowCount) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
    const oldStock = money(selected.rows[0]!.stock);
    const newStock = oldStock + (input.direction === 'in' ? input.quantity : -input.quantity);
    if (newStock < 0) throw new ApiError(409, 'INSUFFICIENT_STOCK', 'Stock cannot be reduced below zero.');
    const updated = await client.query(
      `UPDATE products SET stock = $1, updated_at = now()
       WHERE id = $2 AND store_id = $3
       RETURNING id,name,sku,stock::float8 AS stock,low_stock::float8 AS "lowStock"`,
      [newStock, req.params.id, storeId],
    );
    await client.query(
      `INSERT INTO stock_movements (store_id,product_id,user_id,movement_type,quantity,reason)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [storeId, req.params.id, userId, input.direction === 'in' ? 'Stock In' : 'Stock Out',
        input.direction === 'in' ? input.quantity : -input.quantity, input.reason],
    );
    return updated.rows[0];
  });
  response(res, product);
}));

const customerSchema = z.object({
  name: z.string().trim().min(1).max(160),
  phone: z.string().trim().min(7).max(20),
  group: z.enum(['Regular', 'Loyalty', 'VIP']).default('Regular'),
  active: z.boolean().default(true),
});

app.get('/api/v1/customers', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const customers = await cachedStoreValue(storeId, 'customers', 20, async () => {
    const result = await pool.query(
      `SELECT c.id,c.name,c.phone,c.customer_group AS "group",c.active,c.points,
            c.created_at AS created,COUNT(o.id)::int AS orders,
            COALESCE(SUM(o.total) FILTER (WHERE o.status = 'Completed'),0)::float8 AS spent
     FROM customers c LEFT JOIN orders o ON o.customer_id = c.id AND o.store_id = c.store_id
     WHERE c.store_id = $1
     GROUP BY c.id ORDER BY c.created_at DESC`,
      [storeId],
    );
    return result.rows;
  });
  response(res, customers);
}));

app.post('/api/v1/customers', requireRoles('Owner', 'Manager', 'Cashier'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const input = body(customerSchema, req.body);
  const result = await pool.query(
    `INSERT INTO customers (store_id,name,phone,customer_group,active)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id,name,phone,customer_group AS "group",active,points,created_at AS created`,
    [storeId, input.name, input.phone, input.group, input.active],
  );
  response(res, { ...result.rows[0], orders: 0, spent: 0 }, 201);
}));

app.patch('/api/v1/customers/:id', requireRoles('Owner', 'Manager', 'Cashier'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const input = body(customerSchema.partial().refine((value) => Object.keys(value).length > 0), req.body);
  const columns: Record<string, string> = { name: 'name', phone: 'phone', group: 'customer_group', active: 'active' };
  const values: unknown[] = [req.params.id, storeId];
  const sets = Object.entries(input).map(([key, value], i) => {
    values.push(value);
    return `${columns[key]} = $${i + 3}`;
  });
  const result = await pool.query(
    `UPDATE customers SET ${sets.join(', ')}, updated_at = now()
     WHERE id = $1 AND store_id = $2
     RETURNING id,name,phone,customer_group AS "group",active,points,created_at AS created`,
    values,
  );
  if (!result.rowCount) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer was not found.');
  response(res, result.rows[0]);
}));

app.delete('/api/v1/customers/:id', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query(
    'UPDATE customers SET active = false, updated_at = now() WHERE id = $1 AND store_id = $2 RETURNING id',
    [req.params.id, storeId],
  );
  if (!result.rowCount) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer was not found.');
  response(res, { deleted: true });
}));

const orderItemSchema = z.union([
  z.object({ productId: z.string().uuid(), quantity: z.number().finite().positive().max(1_000_000) }),
  z.object({
    name: z.string().trim().min(1).max(180),
    unit: z.string().trim().min(1).max(30),
    quantity: z.number().finite().positive().max(1_000_000),
    unitPrice: z.number().finite().min(0),
  }),
]);
const orderSchema = z.object({
  customerId: z.string().uuid().optional(),
  customerName: z.string().trim().max(160).default(''),
  customerPhone: z.string().trim().max(20).default(''),
  channel: z.enum(['Walk-in Sale', 'Home Delivery', 'Online Order', 'Smart Khata']).default('Walk-in Sale'),
  paymentMethod: paymentEnum,
  discount: z.number().finite().min(0).default(0),
  tax: z.number().finite().min(0).default(0),
  items: z.array(orderItemSchema).min(1).max(100),
});

app.get('/api/v1/orders', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const orders = await cachedStoreValue(storeId, 'orders', 10, async () => {
    const result = await pool.query(
      `SELECT o.id,o.order_number AS "orderNumber",o.customer_name AS customer,
            o.customer_phone AS phone,o.created_at AS date,o.status,o.channel,
            o.payment_method AS "paymentMethod",o.payment_status AS "paymentStatus",
            o.subtotal::float8 AS subtotal,o.discount::float8 AS discount,
            o.tax::float8 AS tax,o.total::float8 AS total,
            COUNT(i.id)::int AS items
     FROM orders o LEFT JOIN order_items i ON i.order_id = o.id
     WHERE o.store_id = $1
     GROUP BY o.id ORDER BY o.created_at DESC LIMIT 500`,
      [storeId],
    );
    return result.rows;
  });
  response(res, orders);
}));

app.post('/api/v1/orders', requireRoles('Owner', 'Manager', 'Cashier'), asyncRoute(async (req, res) => {
  const { storeId, userId } = auth(req);
  const input = body(orderSchema, req.body);
  const result = await inTransaction(async (client) => {
    let customerName = input.customerName;
    let customerPhone = input.customerPhone;
    if (input.customerId) {
      const customer = await client.query<{ name: string; phone: string }>(
        'SELECT name,phone FROM customers WHERE id = $1 AND store_id = $2 AND active = true',
        [input.customerId, storeId],
      );
      if (!customer.rowCount) throw new ApiError(404, 'CUSTOMER_NOT_FOUND', 'Customer was not found.');
      customerName = customer.rows[0]!.name;
      customerPhone = customer.rows[0]!.phone;
    }

    const items: Array<{ productId: string | null; name: string; sku: string; unit: string; quantity: number; unitPrice: number; cost: number; lineTotal: number }> = [];
    const reservedStock = new Map<string, number>();
    for (const item of input.items) {
      if ('productId' in item) {
        const product = await client.query<{
          id: string; name: string; sku: string; unit: string; price: string; cost: string; stock: string;
        }>(
          `SELECT id,name,sku,unit,price::text,cost::text,stock::text
           FROM products WHERE id = $1 AND store_id = $2 AND active = true FOR UPDATE`,
          [item.productId, storeId],
        );
        if (!product.rowCount) throw new ApiError(404, 'PRODUCT_NOT_FOUND', 'One of the selected products no longer exists.');
        const row = product.rows[0]!;
        const alreadyReserved = reservedStock.get(row.id) ?? 0;
        if (money(row.stock) - alreadyReserved < item.quantity) {
          throw new ApiError(409, 'INSUFFICIENT_STOCK', `Not enough stock for ${row.name}.`);
        }
        reservedStock.set(row.id, alreadyReserved + item.quantity);
        const price = money(row.price);
        items.push({
          productId: row.id, name: row.name, sku: row.sku, unit: row.unit,
          quantity: item.quantity, unitPrice: price, cost: money(row.cost),
          lineTotal: Math.round(item.quantity * price * 100) / 100,
        });
      } else {
        items.push({
          productId: null, name: item.name, sku: '', unit: item.unit,
          quantity: item.quantity, unitPrice: item.unitPrice, cost: 0,
          lineTotal: Math.round(item.quantity * item.unitPrice * 100) / 100,
        });
      }
    }
    const subtotal = Math.round(items.reduce((sum, item) => sum + item.lineTotal, 0) * 100) / 100;
    if (input.discount > subtotal + input.tax) {
      throw new ApiError(400, 'INVALID_DISCOUNT', 'Discount cannot exceed the subtotal and tax.');
    }
    const total = Math.round((subtotal + input.tax - input.discount) * 100) / 100;
    const isCash = input.paymentMethod === 'Cash';
    const status = isCash ? 'Completed' : 'Pending';
    const paymentStatus = input.paymentMethod === 'Credit' ? 'Credit' : isCash ? 'Paid' : 'Pending';
    const order = await client.query<{ id: string; order_number: string }>(
      `INSERT INTO orders
       (store_id,order_number,customer_id,customer_name,customer_phone,channel,status,
        payment_method,payment_status,subtotal,discount,tax,total,created_by)
       VALUES ($1,'ORD-' || to_char(now(),'YYYYMMDD') || '-' || upper(substr(gen_random_uuid()::text,1,8)),
        $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING id,order_number`,
      [storeId, input.customerId ?? null, customerName, customerPhone, input.channel, status,
        input.paymentMethod, paymentStatus, subtotal, input.discount, input.tax, total, userId],
    );
    for (const item of items) {
      await client.query(
        `INSERT INTO order_items (order_id,product_id,product_name,sku,unit,quantity,unit_price,cost_snapshot,line_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [order.rows[0]!.id, item.productId, item.name, item.sku, item.unit, item.quantity,
          item.unitPrice, item.cost, item.lineTotal],
      );
      if (item.productId) {
        await client.query('UPDATE products SET stock = stock - $1, updated_at = now() WHERE id = $2', [item.quantity, item.productId]);
        await client.query(
          `INSERT INTO stock_movements (store_id,product_id,user_id,movement_type,quantity,reason,order_id)
           VALUES ($1,$2,$3,'Sale',$4,$5,$6)`,
          [storeId, item.productId, userId, -item.quantity, `Sale ${order.rows[0]!.order_number}`, order.rows[0]!.id],
        );
      }
    }
    return {
      id: order.rows[0]!.id,
      orderNumber: order.rows[0]!.order_number,
      status,
      paymentStatus,
      subtotal,
      discount: input.discount,
      tax: input.tax,
      total,
      itemCount: items.length,
      note: isCash ? undefined : 'Payment has not been verified by a payment provider.',
    };
  });
  void publishStoreNotification(
    storeId,
    'New order',
    `Order ${result.orderNumber} was created. Total: ₹${result.total.toFixed(2)}.`,
  ).catch((error: unknown) => {
    console.error('Order notification could not be published:', error);
  });
  void sendWhatsAppNotification(
    storeId,
    'New Orders',
    'New order',
    `Order ${result.orderNumber} was created. Total: ₹${result.total.toFixed(2)}.`,
  ).catch((error: unknown) => {
    console.error('Order WhatsApp alert could not be sent:', error);
  });
  response(res, result, 201);
}));

app.get('/api/v1/orders/:id', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const order = await pool.query(
    `SELECT id,order_number AS "orderNumber",customer_name AS customer,customer_phone AS phone,
            channel,status,payment_method AS "paymentMethod",payment_status AS "paymentStatus",
            subtotal::float8 AS subtotal,discount::float8 AS discount,tax::float8 AS tax,
            total::float8 AS total,created_at AS date
     FROM orders WHERE id = $1 AND store_id = $2`,
    [req.params.id, storeId],
  );
  if (!order.rowCount) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order was not found.');
  const items = await pool.query(
    `SELECT product_name AS name,sku,unit,quantity::float8 AS quantity,
            unit_price::float8 AS "unitPrice",line_total::float8 AS total
     FROM order_items WHERE order_id = $1`,
    [req.params.id],
  );
  response(res, { ...order.rows[0], items: items.rows });
}));

app.patch('/api/v1/orders/:id/status', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId, userId } = auth(req);
  const input = body(z.object({ status: z.enum(['Completed', 'Cancelled']) }), req.body);
  const result = await inTransaction(async (client) => {
    const selected = await client.query<{ id: string; status: string; order_number: string; payment_status: string }>(
      'SELECT id,status,order_number,payment_status FROM orders WHERE id = $1 AND store_id = $2 FOR UPDATE',
      [req.params.id, storeId],
    );
    if (!selected.rowCount) throw new ApiError(404, 'ORDER_NOT_FOUND', 'Order was not found.');
    const order = selected.rows[0]!;
    if (order.status === input.status) return { id: order.id, status: order.status };
    if (order.status !== 'Pending') throw new ApiError(409, 'ORDER_STATE_CONFLICT', 'Only pending orders can be completed or cancelled.');
    if (input.status === 'Completed' && order.payment_status === 'Pending') {
      await client.query("UPDATE orders SET payment_status = 'Paid' WHERE id = $1", [order.id]);
    }
    if (input.status === 'Cancelled') {
      const items = await client.query<{ product_id: string; quantity: string }>(
        'SELECT product_id,quantity::text FROM order_items WHERE order_id = $1 AND product_id IS NOT NULL',
        [order.id],
      );
      for (const item of items.rows) {
        await client.query('UPDATE products SET stock = stock + $1, updated_at = now() WHERE id = $2 AND store_id = $3',
          [item.quantity, item.product_id, storeId]);
        await client.query(
          `INSERT INTO stock_movements (store_id,product_id,user_id,movement_type,quantity,reason,order_id)
           VALUES ($1,$2,$3,'Sale Reversal',$4,$5,$6)`,
          [storeId, item.product_id, userId, item.quantity, `Cancelled ${order.order_number}`, order.id],
        );
      }
    }
    const updated = await client.query(
      'UPDATE orders SET status = $1, updated_at = now() WHERE id = $2 RETURNING id,status,payment_status AS "paymentStatus"',
      [input.status, order.id],
    );
    return updated.rows[0];
  });
  response(res, result);
}));

app.get('/api/v1/inventory/movements', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query(
    `SELECT sm.id,sm.product_id AS "productId",p.name AS product,p.unit,
            sm.movement_type AS type,sm.quantity::float8 AS quantity,
            sm.reason,sm.created_at AS date
     FROM stock_movements sm JOIN products p ON p.id = sm.product_id
     WHERE sm.store_id = $1 ORDER BY sm.created_at DESC LIMIT 500`,
    [storeId],
  );
  response(res, result.rows);
}));

app.get('/api/v1/dashboard/summary', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const summary = await cachedStoreValue(storeId, 'dashboard-summary', 10, async () => {
    const [metrics, recentOrders, bestSellers] = await Promise.all([
    pool.query(
      `SELECT
         COALESCE(SUM(total) FILTER (WHERE status = 'Completed' AND created_at >= date_trunc('day',now())),0)::float8 AS "todaySales",
         COUNT(*) FILTER (WHERE created_at >= date_trunc('day',now()))::int AS "todayOrders",
         (SELECT COUNT(*)::int FROM products WHERE store_id = $1 AND active = true) AS "totalProducts",
         (SELECT COUNT(*)::int FROM products WHERE store_id = $1 AND active = true AND stock <= low_stock) AS "lowStock"
       FROM orders WHERE store_id = $1`,
      [storeId],
    ),
    pool.query(
      `SELECT id,order_number AS "orderNumber",customer_name AS customer,total::float8 AS total,status,created_at AS date
       FROM orders WHERE store_id = $1 ORDER BY created_at DESC LIMIT 8`,
      [storeId],
    ),
    pool.query(
      `SELECT i.product_name AS name,SUM(i.quantity)::float8 AS quantity,
              SUM(i.line_total)::float8 AS revenue
       FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.store_id = $1 AND o.status = 'Completed'
       GROUP BY i.product_name ORDER BY SUM(i.quantity) DESC LIMIT 5`,
      [storeId],
    ),
    ]);
    return { metrics: metrics.rows[0], recentOrders: recentOrders.rows, bestSellers: bestSellers.rows };
  });
  response(res, summary);
}));

app.get('/api/v1/reports/sales', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const query = body(z.object({
    from: z.string().date().optional(),
    to: z.string().date().optional(),
  }), req.query);
  const from = query.from ?? new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10);
  const to = query.to ?? new Date().toISOString().slice(0, 10);
  if (from > to) throw new ApiError(400, 'INVALID_DATE_RANGE', 'The start date must be on or before the end date.');
  const report = await cachedStoreValue(storeId, `sales-report:${from}:${to}`, 20, async () => {
    const [totals, days, categories, topProducts] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS "orderCount",
              COALESCE(SUM(total) FILTER (WHERE status = 'Completed'),0)::float8 AS sales,
              COALESCE(SUM(discount) FILTER (WHERE status = 'Completed'),0)::float8 AS discounts,
              COALESCE(SUM(tax) FILTER (WHERE status = 'Completed'),0)::float8 AS tax,
              COALESCE((
                SELECT SUM(per_order.margin - per_order.discount)
                FROM (
                  SELECT completed.id, completed.discount,
                         COALESCE(SUM(i.line_total - i.quantity * i.cost_snapshot),0) AS margin
                  FROM orders completed
                  LEFT JOIN order_items i ON i.order_id = completed.id
                  WHERE completed.store_id = $1 AND completed.status = 'Completed'
                    AND completed.created_at >= $2::date
                    AND completed.created_at < ($3::date + interval '1 day')
                  GROUP BY completed.id, completed.discount
                ) AS per_order
              ),0)::float8 AS "grossProfit"
       FROM orders WHERE store_id = $1 AND created_at >= $2::date
         AND created_at < ($3::date + interval '1 day')`,
      [storeId, from, to],
    ),
    pool.query(
      `SELECT date_trunc('day',created_at)::date AS date,
              COUNT(*)::int AS orders,
              COALESCE(SUM(total) FILTER (WHERE status = 'Completed'),0)::float8 AS sales,
              COALESCE(SUM(tax) FILTER (WHERE status = 'Completed'),0)::float8 AS tax
       FROM orders WHERE store_id = $1 AND created_at >= $2::date
         AND created_at < ($3::date + interval '1 day')
       GROUP BY 1 ORDER BY 1`,
      [storeId, from, to],
    ),
    pool.query(
      `SELECT p.category,COALESCE(SUM(i.line_total),0)::float8 AS sales,
              COALESCE(SUM(i.quantity),0)::float8 AS quantity
       FROM order_items i JOIN orders o ON o.id = i.order_id
       LEFT JOIN products p ON p.id = i.product_id
       WHERE o.store_id = $1 AND o.status = 'Completed'
         AND o.created_at >= $2::date AND o.created_at < ($3::date + interval '1 day')
       GROUP BY p.category ORDER BY sales DESC`,
      [storeId, from, to],
    ),
    pool.query(
      `SELECT i.product_name AS name,
              SUM(i.quantity)::float8 AS quantity,
              SUM(i.line_total)::float8 AS sales
       FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.store_id = $1 AND o.status = 'Completed'
         AND o.created_at >= $2::date AND o.created_at < ($3::date + interval '1 day')
       GROUP BY i.product_name ORDER BY SUM(i.quantity) DESC LIMIT 10`,
      [storeId, from, to],
    ),
    ]);
    return { from, to, ...totals.rows[0], days: days.rows, categories: categories.rows, topProducts: topProducts.rows };
  });
  response(res, report);
}));

app.get('/api/v1/settings/:section', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const section = z.string().parse(req.params.section);
  if (!allowedSettings.has(section)) throw new ApiError(404, 'SETTING_NOT_FOUND', 'Settings section was not found.');
  const result = await pool.query(
    'SELECT settings,updated_at AS "updatedAt" FROM store_settings WHERE store_id = $1 AND section = $2',
    [storeId, section],
  );
  response(res, result.rows[0] ?? { settings: {}, updatedAt: null });
}));

app.put('/api/v1/settings/:section', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const section = z.string().parse(req.params.section);
  if (!allowedSettings.has(section)) throw new ApiError(404, 'SETTING_NOT_FOUND', 'Settings section was not found.');
  const settings = body(z.record(z.string(), z.unknown()), req.body);
  if (JSON.stringify(settings).length > 20_000) throw new ApiError(413, 'SETTINGS_TOO_LARGE', 'Settings payload is too large.');
  const result = await pool.query(
    `INSERT INTO store_settings (store_id,section,settings)
     VALUES ($1,$2,$3::jsonb)
     ON CONFLICT (store_id,section) DO UPDATE SET settings = EXCLUDED.settings,updated_at = now()
     RETURNING settings,updated_at AS "updatedAt"`,
    [storeId, section, JSON.stringify(settings)],
  );
  response(res, result.rows[0]);
}));

app.get('/api/v1/subscription', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query(
    `SELECT plan,cadence,
            CASE WHEN status = 'active' AND (expires_at IS NULL OR expires_at <= now())
                   OR status = 'trial' AND (expires_at IS NULL OR expires_at <= now())
              THEN 'expired' ELSE status END AS status,
            pending_plan AS "pendingPlan",pending_cadence AS "pendingCadence",
            expires_at AS "expiresAt",updated_at AS "updatedAt"
     FROM subscriptions WHERE store_id = $1`,
    [storeId],
  );
  response(res, result.rows[0] ?? null);
}));

app.post('/api/v1/subscription/checkout', requireRoles('Owner'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const input = body(z.object({
    plan: z.enum(['Starter', 'Business', 'Enterprise']),
    cadence: z.enum(['monthly', 'yearly']),
  }), req.body);
  response(res, await createSubscriptionPaymentLink(storeId, input.plan, input.cadence));
}));

app.post('/api/v1/subscription/verify-payment', requireRoles('Owner'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const paid = await verifyLatestSubscriptionPayment(storeId);
  const result = await pool.query(
    `SELECT plan,cadence,
            CASE WHEN status = 'active' AND (expires_at IS NULL OR expires_at <= now()) THEN 'expired' ELSE status END AS status,
            pending_plan AS "pendingPlan",pending_cadence AS "pendingCadence",
            expires_at AS "expiresAt"
     FROM subscriptions WHERE store_id = $1`,
    [storeId],
  );
  response(res, { ...(result.rows[0] ?? {}), paymentVerified: paid });
}));

app.get('/api/v1/subscription/history', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  response(res, await getSubscriptionBillingHistory(storeId));
}));

app.get('/api/v1/subscription/cancellation-preview', requireRoles('Owner'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  response(res, await getSubscriptionCancellationPreview(storeId));
}));

app.delete('/api/v1/subscription', requireRoles('Owner'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  await cancelOpenSubscriptionPaymentLinks(storeId);
  response(res, await cancelSubscriptionWithRefund(storeId));
}));

async function requireSuperAdmin(req: AuthRequest, _res: Response, next: NextFunction) {
  try {
    if (superAdminEmails.length === 0) {
      throw new ApiError(503, 'SUPER_ADMIN_NOT_CONFIGURED', 'Configure SUPERADMIN_EMAILS on the API server first.');
    }
    const { userId } = auth(req);
    const result = await pool.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [userId]);
    if (!result.rows[0] || !superAdminEmails.includes(result.rows[0].email.toLowerCase())) {
      throw new ApiError(403, 'SUPER_ADMIN_REQUIRED', 'This account is not authorized for platform administration.');
    }
    next();
  } catch (error) {
    next(error);
  }
}

app.get('/api/v1/super-admin/settings', requireSuperAdmin, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT free_trial_days AS "freeTrialDays",updated_at AS "updatedAt"
     FROM platform_settings WHERE id = 1`,
  );
  response(res, result.rows[0] ?? null);
}));

app.put('/api/v1/super-admin/settings', requireSuperAdmin, asyncRoute(async (req, res) => {
  const { userId } = auth(req);
  const input = body(z.object({ freeTrialDays: z.number().int().min(0).max(3650) }), req.body);
  const result = await pool.query(
    `UPDATE platform_settings
     SET free_trial_days = $1,updated_at = now(),updated_by = $2
     WHERE id = 1
     RETURNING free_trial_days AS "freeTrialDays",updated_at AS "updatedAt"`,
    [input.freeTrialDays, userId],
  );
  response(res, result.rows[0] ?? null);
}));

app.get('/api/v1/super-admin/stores', requireSuperAdmin, asyncRoute(async (_req, res) => {
  const result = await pool.query(
    `SELECT s.id,s.name,s.email,s.created_at AS "createdAt",
            sub.plan,sub.status,sub.expires_at AS "expiresAt",
            CASE WHEN sub.status = 'trial' AND sub.expires_at > now()
              THEN GREATEST(0,CEIL(EXTRACT(EPOCH FROM (sub.expires_at - now())) / 86400))::int
              ELSE 0 END AS "trialDaysRemaining"
     FROM stores s LEFT JOIN subscriptions sub ON sub.store_id = s.id
     ORDER BY s.created_at DESC`,
  );
  response(res, result.rows);
}));

app.get('/api/v1/staff', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query(
    `SELECT m.id,m.role,m.active,m.created_at AS "createdAt",
            u.id AS "userId",u.full_name AS name,u.email,u.phone
     FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.store_id = $1 ORDER BY m.created_at`,
    [storeId],
  );
  response(res, result.rows);
}));

app.post('/api/v1/staff/invites', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const input = body(z.object({
    email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
    role: roleEnum,
  }), req.body);
  const inviteCode = createInviteCode();
  const result = await pool.query(
    `INSERT INTO staff_invites (store_id,email,role,token_hash,expires_at)
     VALUES ($1,$2,$3,$4,now() + interval '7 days')
     RETURNING id,email,role,expires_at AS "expiresAt"`,
    [storeId, input.email, input.role, hashInvite(inviteCode)],
  );
  response(res, { ...result.rows[0], inviteCode, note: 'Share this one-time code with the invited user; email delivery is not configured.' }, 201);
}));

app.patch('/api/v1/staff/:id', requireRoles('Owner'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const input = body(z.object({ role: roleEnum.optional(), active: z.boolean().optional() })
    .refine((value) => Object.keys(value).length > 0), req.body);
  const values: unknown[] = [req.params.id, storeId];
  const sets: string[] = [];
  if (input.role !== undefined) { values.push(input.role); sets.push(`role = $${values.length}`); }
  if (input.active !== undefined) { values.push(input.active); sets.push(`active = $${values.length}`); }
  const result = await pool.query(
    `UPDATE memberships SET ${sets.join(', ')}
     WHERE id = $1 AND store_id = $2 AND role <> 'Owner'
     RETURNING id,role,active`,
    values,
  );
  if (!result.rowCount) throw new ApiError(404, 'STAFF_NOT_FOUND', 'Staff member was not found.');
  response(res, result.rows[0]);
}));

app.get('/api/v1/exports/:kind.csv', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  if (req.params.kind === 'products') {
    const result = await pool.query(
      `SELECT name,sku,barcode,category,unit,cost::float8 AS cost,price::float8 AS price,
              stock::float8 AS stock,low_stock::float8 AS "lowStock"
       FROM products WHERE store_id = $1 AND active = true ORDER BY name`,
      [storeId],
    );
    sendCsv(res, 'products.csv', ['Name','SKU','Barcode','Category','Unit','Cost','Price','Stock','Low Stock'],
      result.rows.map((row) => Object.values(row)));
    return;
  }
  if (req.params.kind === 'customers') {
    const result = await pool.query(
      `SELECT name,phone,customer_group AS "group",active,points,created_at AS created
       FROM customers WHERE store_id = $1 ORDER BY name`,
      [storeId],
    );
    sendCsv(res, 'customers.csv', ['Name','Phone','Group','Active','Points','Created'],
      result.rows.map((row) => Object.values(row)));
    return;
  }
  if (req.params.kind === 'orders') {
    const result = await pool.query(
      `SELECT order_number AS "orderNumber",customer_name AS customer,customer_phone AS phone,
              channel,status,payment_method AS "paymentMethod",payment_status AS "paymentStatus",
              subtotal::float8 AS subtotal,discount::float8 AS discount,tax::float8 AS tax,
              total::float8 AS total,created_at AS date
       FROM orders WHERE store_id = $1 ORDER BY created_at DESC`,
      [storeId],
    );
    sendCsv(res, 'orders.csv', ['Order','Customer','Phone','Channel','Status','Payment Method','Payment Status','Subtotal','Discount','Tax','Total','Date'],
      result.rows.map((row) => Object.values(row)));
    return;
  }
  throw new ApiError(404, 'EXPORT_NOT_FOUND', 'This export type is not available.');
}));

app.get('/api/v1/backups/export', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const tables = ['products', 'customers', 'orders', 'order_items', 'stock_movements', 'store_settings', 'subscriptions'];
  const snapshot: Record<string, unknown> = { exportedAt: new Date().toISOString(), formatVersion: 1 };
  const store = await pool.query('SELECT * FROM stores WHERE id = $1', [storeId]);
  snapshot.store = store.rows[0] ?? null;
  for (const table of tables) {
    const result = table === 'order_items'
      ? await pool.query(
        `SELECT i.* FROM order_items i
         JOIN orders o ON o.id = i.order_id
         WHERE o.store_id = $1`,
        [storeId],
      )
      : await pool.query(`SELECT * FROM ${table} WHERE store_id = $1`, [storeId]);
    snapshot[table] = result.rows;
  }
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="kyro-backup-${storeId}.json"`);
  res.send(JSON.stringify(snapshot));
}));

app.get('/api/v1/backups/export.csv', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const snapshot = await getStoreSnapshot(storeId);
  const rows: unknown[][] = [['store', JSON.stringify(snapshot.store)]];
  for (const [table, records] of Object.entries(snapshot)) {
    if (Array.isArray(records)) {
      for (const record of records) rows.push([table, JSON.stringify(record)]);
    }
  }
  sendCsv(res, `kyro-backup-${storeId}.csv`, ['Dataset', 'Record JSON'], rows);
}));

app.get('/api/v1/backups', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query(
    `SELECT id,backup_type AS "type",size_bytes::float8 AS "sizeBytes",
            created_at AS "createdAt"
     FROM backup_snapshots WHERE store_id = $1
     ORDER BY created_at DESC LIMIT 100`,
    [storeId],
  );
  response(res, result.rows);
}));

app.post('/api/v1/backups', requireRoles('Owner', 'Manager'), asyncRoute(async (req, res) => {
  const { storeId, userId } = auth(req);
  const backup = await createStoreBackup(storeId, userId, 'Manual');
  response(res, backup, 201);
}));

app.get('/api/v1/backups/settings', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  await pool.query(
    `INSERT INTO store_settings (store_id, section, settings)
     VALUES ($1, 'backup', '{"autoEnabled":true,"frequency":"Daily"}'::jsonb)
     ON CONFLICT (store_id, section) DO NOTHING`,
    [storeId],
  );
  const result = await pool.query<{ settings: { autoEnabled?: boolean; frequency?: string } }>(
    `SELECT settings FROM store_settings WHERE store_id = $1 AND section = 'backup'`,
    [storeId],
  );
  const settings = result.rows[0]?.settings;
  response(res, {
    autoEnabled: settings?.autoEnabled ?? true,
    frequency: settings?.frequency ?? 'Daily',
  });
}));

app.put('/api/v1/backups/settings', requireRoles('Owner'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const settings = body(z.object({
    autoEnabled: z.boolean(),
    frequency: z.enum(['Daily', 'Weekly', 'Monthly']),
  }), req.body);
  await pool.query(
    `INSERT INTO store_settings (store_id, section, settings)
     VALUES ($1, 'backup', $2::jsonb)
     ON CONFLICT (store_id, section)
     DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`,
    [storeId, JSON.stringify(settings)],
  );
  response(res, settings);
}));

app.get('/api/v1/backups/:id/download', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const id = body(z.string().uuid(), req.params.id);
  const result = await pool.query<{ snapshot: unknown }>(
    'SELECT snapshot FROM backup_snapshots WHERE id = $1 AND store_id = $2',
    [id, storeId],
  );
  if (!result.rowCount) throw new ApiError(404, 'BACKUP_NOT_FOUND', 'Backup was not found.');
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-disposition', `attachment; filename="kyro-backup-${id}.json"`);
  res.send(JSON.stringify(result.rows[0]!.snapshot));
}));

app.delete('/api/v1/backups/:id', requireRoles('Owner'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const id = body(z.string().uuid(), req.params.id);
  const result = await pool.query(
    'DELETE FROM backup_snapshots WHERE id = $1 AND store_id = $2 RETURNING id',
    [id, storeId],
  );
  if (!result.rowCount) throw new ApiError(404, 'BACKUP_NOT_FOUND', 'Backup was not found.');
  response(res, { deleted: true });
}));

app.post('/api/v1/backups/:id/restore', requireRoles('Owner'), asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const id = body(z.string().uuid(), req.params.id);
  await restoreStoreBackup(id, storeId);
  response(res, { restored: true });
}));

app.get('/api/v1/notifications', asyncRoute(async (req, res) => {
  const { storeId } = auth(req);
  const result = await pool.query(
    `SELECT id,title,body,read_at AS "readAt",created_at AS "createdAt"
     FROM notifications WHERE store_id = $1 ORDER BY created_at DESC LIMIT 100`,
    [storeId],
  );
  response(res, result.rows);
}));

app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'The requested API route does not exist.')));

const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  if (error instanceof ApiError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: error.issues.map((issue) => issue.message).join('; ') } });
    return;
  }
  if (
    typeof error === 'object'
    && error !== null
    && 'type' in error
    && error.type === 'entity.too.large'
  ) {
    res.status(413).json({
      error: { code: 'IMAGE_TOO_LARGE', message: 'Images must be 5 MB or smaller.' },
    });
    return;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = String(error.code);
    if (code === '42P01' || code === '42703') {
      res.status(503).json({
        error: {
          code: 'DATABASE_MIGRATION_REQUIRED',
          message: 'The database schema is missing a required table or column. Run the backend migrations and try again.',
        },
      });
      return;
    }
    if (code === '23505') {
      res.status(409).json({ error: { code: 'DUPLICATE_RECORD', message: 'A record with the same unique value already exists.' } });
      return;
    }
    if (code === '23503') {
      res.status(400).json({ error: { code: 'INVALID_REFERENCE', message: 'A referenced record does not exist.' } });
      return;
    }
  }
  if (config.NODE_ENV !== 'test') console.error('Unhandled API error:', error);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected server error occurred.' } });
};
app.use(errorHandler);

export { app };
