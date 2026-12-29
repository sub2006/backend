import { createClient } from 'redis';
import { config } from './config.js';
import { pool } from './db.js';

const redisUrl = new URL(config.REDIS_URL);
export const redisClient = createClient({
  url: config.REDIS_URL,
  pingInterval: 30_000,
  socket: {
    reconnectStrategy: (retries) =>
      Math.min(250 * 2 ** Math.min(retries, 7), 30_000) +
      Math.floor(Math.random() * 250),
    ...(redisUrl.protocol === 'rediss:' && {
      tls: true,
      servername: redisUrl.hostname,
    }),
  },
});
redisClient.on('error', (error) => console.error('Redis connection error:', error));

export async function connectCache(): Promise<void> {
  if (!redisClient.isOpen) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Redis connection timed out after 3 seconds.')),
          3_000,
        );
      });
      await Promise.race([redisClient.connect(), timeout]);
    } catch (error) {
      if (config.NODE_ENV === 'production') throw error;
      console.error('Redis unavailable; continuing without cached reads:', error);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export async function closeCache(): Promise<void> {
  if (redisClient.isOpen) await redisClient.quit();
}

export async function cachedStoreValue<T>(
  storeId: string,
  resource: string,
  ttlSeconds: number,
  load: () => Promise<T>,
): Promise<T> {
  const version = await pool.query<{ data_version: string }>(
    'SELECT data_version::text FROM stores WHERE id = $1',
    [storeId],
  );
  if (!version.rowCount) throw new Error('Store cache namespace was not found.');

  const key = `kyro:v1:store:${storeId}:${version.rows[0]!.data_version}:${resource}`;
  if (redisClient.isReady) {
    try {
      const cached = await redisClient.get(key);
      if (cached !== null) {
        try {
          return JSON.parse(cached) as T;
        } catch (error) {
          console.error('Invalid Redis cache entry; deleting it:', error);
          await redisClient.del(key);
        }
      }
    } catch (error) {
      console.error('Redis cache read failed; using PostgreSQL:', error);
    }
  }

  const value = await load();
  if (redisClient.isReady) {
    try {
      await redisClient.set(key, JSON.stringify(value), { EX: ttlSeconds });
    } catch (error) {
      console.error('Redis cache write failed:', error);
    }
  }
  return value;
}
