import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  TRUST_PROXY_HOPS: z.coerce.number().int().nonnegative().default(0),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().url().default('redis://localhost:6379'),
  JWT_SECRET: z.string().min(32),
  CORS_ORIGINS: z.string().default(''),
  SUPERADMIN_EMAILS: z.string().default(''),
  R2_ACCOUNT_ID: z.string().default(''),
  R2_ACCESS_KEY_ID: z.string().default(''),
  R2_SECRET_ACCESS_KEY: z.string().default(''),
  R2_BUCKET: z.string().default(''),
  R2_PUBLIC_BASE_URL: z.string().default(''),
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  WHATSAPP_ACCESS_TOKEN: z.string().default(''),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default(''),
  WHATSAPP_TEMPLATE_NAME: z.string().default(''),
  WHATSAPP_TEMPLATE_LANGUAGE: z.string().default('en_US'),
  WHATSAPP_GRAPH_API_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v27.0'),
});

const parsedConfig = configSchema.safeParse(process.env);
if (!parsedConfig.success) {
  const issues = parsedConfig.error.issues
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ');
  throw new Error(
    `Invalid backend configuration (${issues}). Copy backend/.env.example to backend/.env and set the required values.`,
  );
}

export const config = parsedConfig.data;
export const corsOrigins = config.CORS_ORIGINS
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
export const superAdminEmails = config.SUPERADMIN_EMAILS
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);
const r2ConfigValues = [
  config.R2_ACCOUNT_ID,
  config.R2_ACCESS_KEY_ID,
  config.R2_SECRET_ACCESS_KEY,
  config.R2_BUCKET,
  config.R2_PUBLIC_BASE_URL,
];
if (r2ConfigValues.some(Boolean) && r2ConfigValues.some((value) => !value)) {
  throw new Error('Set all R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, and R2_PUBLIC_BASE_URL values together.');
}
export const r2Enabled = r2ConfigValues.every(Boolean);
const whatsappConfigValues = [
  config.WHATSAPP_ACCESS_TOKEN,
  config.WHATSAPP_PHONE_NUMBER_ID,
  config.WHATSAPP_TEMPLATE_NAME,
];
if (whatsappConfigValues.some(Boolean) && whatsappConfigValues.some((value) => !value)) {
  throw new Error('Set WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, and WHATSAPP_TEMPLATE_NAME together to enable WhatsApp alerts.');
}
export const whatsappEnabled = whatsappConfigValues.every(Boolean);
