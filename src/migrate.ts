import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pool } from './db.js';

const initialMigrationPath = fileURLToPath(new URL('../db/migrations/001_initial.sql', import.meta.url));
const backupMigrationPath = fileURLToPath(new URL('../db/migrations/002_backups.sql', import.meta.url));
const refreshTokensMigrationPath = fileURLToPath(new URL('../db/migrations/003_refresh_tokens.sql', import.meta.url));
const productImagesMigrationPath = fileURLToPath(new URL('../db/migrations/004_product_images.sql', import.meta.url));
const storeLogosMigrationPath = fileURLToPath(new URL('../db/migrations/005_store_logos.sql', import.meta.url));
const scannerSessionsMigrationPath = fileURLToPath(new URL('../db/migrations/006_scanner_sessions.sql', import.meta.url));
const pendingSubscriptionPlanMigrationPath = fileURLToPath(new URL('../db/migrations/007_pending_subscription_plan.sql', import.meta.url));
const subscriptionExpiryPaymentsMigrationPath = fileURLToPath(new URL('../db/migrations/008_subscription_expiry_payments.sql', import.meta.url));
const platformFreeTrialMigrationPath = fileURLToPath(new URL('../db/migrations/009_platform_free_trial.sql', import.meta.url));
const r2ImageStorageMigrationPath = fileURLToPath(new URL('../db/migrations/010_r2_image_storage.sql', import.meta.url));
const subscriptionRefundsMigrationPath = fileURLToPath(new URL('../db/migrations/011_subscription_refunds.sql', import.meta.url));
const scaleIndexesMigrationPath = fileURLToPath(new URL('../db/migrations/012_scale_indexes.sql', import.meta.url));

try {
  const existingSchema = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.users') IS NOT NULL AS exists`,
  );
  if (!existingSchema.rows[0]!.exists) {
    await pool.query(await readFile(initialMigrationPath, 'utf8'));
    console.log('Initial database migration applied.');
  }

  const backupsSchema = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.backup_snapshots') IS NOT NULL AS exists`,
  );
  if (!backupsSchema.rows[0]!.exists) {
    await pool.query(await readFile(backupMigrationPath, 'utf8'));
    console.log('Backup database migration applied.');
  }

  const refreshTokensSchema = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.refresh_tokens') IS NOT NULL AS exists`,
  );
  if (!refreshTokensSchema.rows[0]!.exists) {
    await pool.query(await readFile(refreshTokensMigrationPath, 'utf8'));
    console.log('Refresh token migration applied.');
  }

  const productImagesSchema = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.product_images') IS NOT NULL AS exists`,
  );
  if (!productImagesSchema.rows[0]!.exists) {
    await pool.query(await readFile(productImagesMigrationPath, 'utf8'));
    console.log('Product image migration applied.');
  }

  const storeLogosSchema = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.store_logos') IS NOT NULL AS exists`,
  );
  if (!storeLogosSchema.rows[0]!.exists) {
    await pool.query(await readFile(storeLogosMigrationPath, 'utf8'));
    console.log('Store logo migration applied.');
  }

  const scannerSessionsSchema = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.scanner_sessions') IS NOT NULL AS exists`,
  );
  if (!scannerSessionsSchema.rows[0]!.exists) {
    await pool.query(await readFile(scannerSessionsMigrationPath, 'utf8'));
    console.log('Scanner sessions migration applied.');
  }

  const pendingPlanColumn = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'subscriptions'
         AND column_name = 'pending_plan'
     ) AS exists`,
  );
  if (!pendingPlanColumn.rows[0]!.exists) {
    await pool.query(await readFile(pendingSubscriptionPlanMigrationPath, 'utf8'));
    console.log('Pending subscription plan migration applied.');
  }

  const subscriptionExpiryColumn = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'subscriptions'
         AND column_name = 'expires_at'
     ) AS exists`,
  );
  const subscriptionPaymentLinksTable = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.subscription_payment_links') IS NOT NULL AS exists`,
  );
  if (!subscriptionExpiryColumn.rows[0]!.exists || !subscriptionPaymentLinksTable.rows[0]!.exists) {
    await pool.query(await readFile(subscriptionExpiryPaymentsMigrationPath, 'utf8'));
    console.log('Subscription expiry and payment migration applied.');
  }

  const platformSettingsTable = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.platform_settings') IS NOT NULL AS exists`,
  );
  if (!platformSettingsTable.rows[0]!.exists) {
    await pool.query(await readFile(platformFreeTrialMigrationPath, 'utf8'));
    console.log('Platform free-trial settings migration applied.');
  }

  const productImageUrlColumn = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'product_images'
         AND column_name = 'object_key'
     ) AS exists`,
  );
  if (!productImageUrlColumn.rows[0]!.exists) {
    await pool.query(await readFile(r2ImageStorageMigrationPath, 'utf8'));
    console.log('R2 image storage migration applied.');
  }

  const subscriptionRefundsTable = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.subscription_refunds') IS NOT NULL AS exists`,
  );
  if (!subscriptionRefundsTable.rows[0]!.exists) {
    await pool.query(await readFile(subscriptionRefundsMigrationPath, 'utf8'));
    console.log('Subscription refund and billing history migration applied.');
  }

  const scaleIndexes = await pool.query<{ customers: boolean; orders: boolean }>(
    `SELECT to_regclass('public.customers_store_created_id_idx') IS NOT NULL AS customers,
            to_regclass('public.orders_store_customer_idx') IS NOT NULL AS orders`,
  );
  if (!scaleIndexes.rows[0]!.customers || !scaleIndexes.rows[0]!.orders) {
    const statements = (await readFile(scaleIndexesMigrationPath, 'utf8'))
      .split(';')
      .map((statement) => statement.trim())
      .filter(Boolean);
    for (const statement of statements) await pool.query(statement);
    console.log('Customer and order scale indexes applied.');
  }
} finally {
  await pool.end();
}
