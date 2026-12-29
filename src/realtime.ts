import type { Server as HttpServer } from 'node:http';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { config, corsOrigins } from './config.js';
import { pool } from './db.js';

export type NotificationPayload = {
  id: string;
  title: string;
  body: string;
  readAt: string | null;
  createdAt: string;
};

let io: Server | null = null;

export function attachRealtime(server: HttpServer): void {
  io = new Server(server, {
    cors: {
      origin(origin, callback) {
        if (
          !origin
          || (corsOrigins.length === 0 && config.NODE_ENV === 'development')
          || corsOrigins.includes(origin)
          || isLocalOrigin(origin)
        ) {
          callback(null, true);
          return;
        }
        callback(new Error('This application origin is not allowed.'));
      },
    },
  });

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token;
      if (typeof token !== 'string' || token.length === 0) {
        next(new Error('Authentication required.'));
        return;
      }

      const payload = jwt.verify(token, config.JWT_SECRET, {
        issuer: 'kyro-retail-api',
        audience: 'kyro-retail-app',
      });
      if (
        typeof payload === 'string'
        || typeof payload.sub !== 'string'
        || typeof payload.storeId !== 'string'
      ) {
        next(new Error('Invalid access token.'));
        return;
      }

      const membership = await pool.query(
        `SELECT 1 FROM memberships
         WHERE user_id = $1 AND store_id = $2 AND active = true`,
        [payload.sub, payload.storeId],
      );
      if (!membership.rowCount) {
        next(new Error('Store access is no longer active.'));
        return;
      }

      socket.data.storeId = payload.storeId;
      next();
    } catch {
      next(new Error('Invalid or expired access token.'));
    }
  });

  io.on('connection', (socket) => {
    const storeId = socket.data.storeId as string;
    void socket.join(storeRoom(storeId));
  });
}

export async function publishStoreNotification(
  storeId: string,
  title: string,
  body: string,
): Promise<NotificationPayload> {
  const result = await pool.query<NotificationPayload>(
    `INSERT INTO notifications (store_id,title,body)
     VALUES ($1,$2,$3)
     RETURNING id,title,body,read_at AS "readAt",created_at AS "createdAt"`,
    [storeId, title, body],
  );
  const notification = result.rows[0]!;
  io?.to(storeRoom(storeId)).emit('notification:new', notification);
  return notification;
}

function storeRoom(storeId: string): string {
  return `store:${storeId}`;
}

function isLocalOrigin(origin: string): boolean {
  if (config.NODE_ENV === 'production') return false;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}
