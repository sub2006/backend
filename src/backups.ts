import type { PoolClient } from 'pg';
import { ApiError } from './auth.js';
import { inTransaction, pool } from './db.js';

export type BackupType = 'Manual' | 'Automatic' | 'Pre-restore';

const tables = [
  'products',
  'product_images',
  'customers',
  'orders',
  'order_items',
  'stock_movements',
  'store_settings',
  'store_logos',
  'subscriptions',
] as const;

export type StoreSnapshot = {
  exportedAt: string;
  formatVersion: 1;
  store: Record<string, unknown> | null;
  [table: string]: unknown;
};

async function collectSnapshot(client: PoolClient, storeId: string): Promise<StoreSnapshot> {
  const store = await client.query('SELECT * FROM stores WHERE id = $1', [storeId]);
  if (!store.rowCount) throw new ApiError(404, 'STORE_NOT_FOUND', 'Store was not found.');

  const snapshot: StoreSnapshot = {
    exportedAt: new Date().toISOString(),
    formatVersion: 1,
    store: store.rows[0] as Record<string, unknown>,
  };
  for (const table of tables) {
    const result = table === 'order_items'
      ? await client.query(
        `SELECT i.* FROM order_items i
         JOIN orders o ON o.id = i.order_id
         WHERE o.store_id = $1`,
        [storeId],
      )
      : await client.query(`SELECT * FROM ${table} WHERE store_id = $1`, [storeId]);
    snapshot[table] = result.rows;
  }
  return snapshot;
}

export async function getStoreSnapshot(storeId: string): Promise<StoreSnapshot> {
  return inTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    return collectSnapshot(client, storeId);
  });
}

export async function createStoreBackup(
  storeId: string,
  createdBy: string | null,
  backupType: BackupType,
  transactionClient?: PoolClient,
): Promise<{ id: string; createdAt: string; sizeBytes: number; backupType: BackupType }> {
  const create = async (client: PoolClient) => {
    const snapshot = await collectSnapshot(client, storeId);
    const json = JSON.stringify(snapshot);
    const result = await client.query<{ id: string; created_at: Date; size_bytes: string }>(
      `INSERT INTO backup_snapshots (store_id, created_by, backup_type, snapshot, size_bytes)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING id, created_at, size_bytes`,
      [storeId, createdBy, backupType, json, Buffer.byteLength(json, 'utf8')],
    );
    const row = result.rows[0]!;
    return {
      id: row.id,
      createdAt: row.created_at.toISOString(),
      sizeBytes: Number(row.size_bytes),
      backupType,
    };
  };

  if (transactionClient) return create(transactionClient);
  return inTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    return create(client);
  });
}

function snapshotRows(snapshot: StoreSnapshot, table: string): Array<Record<string, unknown>> {
  const value = snapshot[table];
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is Record<string, unknown> =>
    typeof row === 'object' && row !== null && !Array.isArray(row),
  );
}

async function insertRows(
  client: PoolClient,
  table: string,
  columns: string[],
  rows: Array<Record<string, unknown>>,
): Promise<void> {
  for (const row of rows) {
    const values = columns.map((column) => row[column] ?? null);
    const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ');
    await client.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
      values,
    );
  }
}

export async function restoreStoreBackup(backupId: string, storeId: string): Promise<void> {
  await inTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`store-backup:${storeId}`]);
    const selected = await client.query<{ snapshot: StoreSnapshot }>(
      'SELECT snapshot FROM backup_snapshots WHERE id = $1 AND store_id = $2 FOR UPDATE',
      [backupId, storeId],
    );
    const snapshot = selected.rows[0]?.snapshot;
    if (!snapshot || snapshot.formatVersion !== 1) {
      throw new ApiError(404, 'BACKUP_NOT_FOUND', 'The requested backup was not found or is unsupported.');
    }
    if (!snapshot.store || snapshot.store.id !== storeId) {
      throw new ApiError(400, 'INVALID_BACKUP', 'The backup does not match this store.');
    }

    await createStoreBackup(storeId, null, 'Pre-restore', client);
    await client.query('DELETE FROM stock_movements WHERE store_id = $1', [storeId]);
    await client.query('DELETE FROM orders WHERE store_id = $1', [storeId]);
    await client.query('DELETE FROM products WHERE store_id = $1', [storeId]);
    await client.query('DELETE FROM customers WHERE store_id = $1', [storeId]);
    await client.query('DELETE FROM store_settings WHERE store_id = $1', [storeId]);
    await client.query('DELETE FROM store_logos WHERE store_id = $1', [storeId]);

    const columns: Record<string, string[]> = {
      products: ['id', 'store_id', 'name', 'sku', 'barcode', 'category', 'unit', 'cost', 'price', 'stock', 'low_stock', 'image_url', 'active', 'created_at', 'updated_at'],
      product_images: ['product_id', 'store_id', 'content_type', 'image_data', 'image_url', 'object_key', 'updated_at'],
      customers: ['id', 'store_id', 'name', 'phone', 'customer_group', 'active', 'points', 'created_at', 'updated_at'],
      orders: ['id', 'store_id', 'order_number', 'customer_id', 'customer_name', 'customer_phone', 'channel', 'status', 'payment_method', 'payment_status', 'subtotal', 'discount', 'tax', 'total', 'created_by', 'created_at', 'updated_at'],
      order_items: ['id', 'order_id', 'product_id', 'product_name', 'sku', 'unit', 'quantity', 'unit_price', 'cost_snapshot', 'line_total'],
      stock_movements: ['id', 'store_id', 'product_id', 'user_id', 'movement_type', 'quantity', 'reason', 'order_id', 'created_at'],
      store_settings: ['store_id', 'section', 'settings', 'updated_at'],
      store_logos: ['store_id', 'content_type', 'image_data', 'image_url', 'object_key', 'updated_at'],
    };
    for (const table of ['products', 'product_images', 'customers', 'orders', 'order_items', 'stock_movements', 'store_settings', 'store_logos']) {
      const rows = snapshotRows(snapshot, table);
      if (table === 'product_images' || table === 'store_logos') {
        for (const row of rows) {
          const data = row.image_data;
          if (
            typeof data === 'object'
            && data !== null
            && 'type' in data
            && data.type === 'Buffer'
            && 'data' in data
            && Array.isArray(data.data)
          ) {
            row.image_data = Buffer.from(data.data);
          }
        }
      }
      await insertRows(client, table, columns[table]!, rows);
    }
    await client.query(
      `UPDATE stores
       SET name = $2, business_type = $3, phone = $4, email = $5, address = $6,
           city = $7, state = $8, postal_code = $9, currency = $10, updated_at = $11
       WHERE id = $1`,
      [
        storeId, snapshot.store.name, snapshot.store.business_type, snapshot.store.phone,
        snapshot.store.email, snapshot.store.address, snapshot.store.city,
        snapshot.store.state, snapshot.store.postal_code, snapshot.store.currency,
        snapshot.store.updated_at,
      ],
    );
    const subscriptions = snapshotRows(snapshot, 'subscriptions')[0];
    if (subscriptions) {
      await client.query(
        `INSERT INTO subscriptions (id, store_id, plan, cadence, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (store_id) DO UPDATE
         SET plan = EXCLUDED.plan, cadence = EXCLUDED.cadence, status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at`,
        [
          subscriptions.id, storeId, subscriptions.plan, subscriptions.cadence,
          subscriptions.status, subscriptions.updated_at,
        ],
      );
    }
  });
}

export async function runScheduledBackups(): Promise<void> {
  const stores = await pool.query<{ store_id: string; frequency: string }>(
    `SELECT store_id, settings->>'frequency' AS frequency
     FROM store_settings
     WHERE section = 'backup' AND settings->>'autoEnabled' = 'true'`,
  );
  for (const store of stores.rows) {
    await inTransaction(async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`store-backup:${store.store_id}`]);
      const last = await client.query<{ created_at: Date }>(
        `SELECT created_at FROM backup_snapshots
         WHERE store_id = $1 AND backup_type = 'Automatic'
         ORDER BY created_at DESC LIMIT 1`,
        [store.store_id],
      );
      const due = !last.rowCount || await client.query(
        `SELECT now() - $2::timestamptz >= CASE $1
           WHEN 'Weekly' THEN interval '7 days'
           WHEN 'Monthly' THEN interval '1 month'
           ELSE interval '1 day'
         END AS due`,
        [store.frequency, last.rows[0]?.created_at ?? new Date(0)],
      ).then((result) => result.rows[0]?.due === true);
      if (due) {
        await createStoreBackup(store.store_id, null, 'Automatic', client);
        await client.query(
          `DELETE FROM backup_snapshots
           WHERE store_id = $1 AND backup_type = 'Automatic'
             AND id NOT IN (
               SELECT id FROM backup_snapshots
               WHERE store_id = $1 AND backup_type = 'Automatic'
               ORDER BY created_at DESC LIMIT 30
             )`,
          [store.store_id],
        );
      }
    });
  }
}
