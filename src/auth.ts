import { createHash, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from './db.js';
import { config } from './config.js';

export type Role = 'Owner' | 'Manager' | 'Cashier';
export type AuthContext = { userId: string; storeId: string; role: Role; membershipId: string };
export type AuthRequest = Request & { auth?: AuthContext };

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export type LoginIdentifier =
  | { kind: 'email'; value: string }
  | { kind: 'phone'; values: string[] };

export function normalizeLoginIdentifier(value: string): LoginIdentifier | null {
  const identifier = value.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier)) {
    return { kind: 'email', value: identifier.toLowerCase() };
  }
  if (!/^\+?[0-9\s().-]+$/.test(identifier)) return null;

  const digits = identifier.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 20) return null;

  const values = new Set([digits]);
  if (digits.length === 10) values.add(`91${digits}`);
  if (digits.length === 12 && digits.startsWith('91')) {
    values.add(digits.slice(2));
  }
  return { kind: 'phone', values: [...values] };
}

export function issueToken(context: Pick<AuthContext, 'userId' | 'storeId'>): string {
  return jwt.sign({ storeId: context.storeId }, config.JWT_SECRET, {
    subject: context.userId,
    expiresIn: '12h',
    issuer: 'kyro-retail-api',
    audience: 'kyro-retail-app',
  });
}

export function hashInvite(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createRefreshToken(): string {
  return randomBytes(48).toString('base64url');
}

export function createInviteCode(): string {
  return randomBytes(32).toString('base64url');
}

export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const header = req.header('authorization');
    if (!header?.startsWith('Bearer ')) {
      throw new ApiError(401, 'AUTH_REQUIRED', 'Sign in to continue.');
    }

    const payload = jwt.verify(header.slice(7), config.JWT_SECRET, {
      issuer: 'kyro-retail-api',
      audience: 'kyro-retail-app',
    });
    if (typeof payload === 'string' || !payload.sub || typeof payload.storeId !== 'string') {
      throw new ApiError(401, 'INVALID_TOKEN', 'The access token is invalid.');
    }

    const membership = await pool.query<{ id: string; role: Role }>(
      `SELECT id, role FROM memberships
       WHERE user_id = $1 AND store_id = $2 AND active = true`,
      [payload.sub, payload.storeId],
    );
    if (!membership.rowCount) {
      throw new ApiError(403, 'STORE_ACCESS_REVOKED', 'You no longer have access to this store.');
    }

    (req as AuthRequest).auth = {
      userId: payload.sub,
      storeId: payload.storeId,
      role: membership.rows[0]!.role,
      membershipId: membership.rows[0]!.id,
    };
    next();
  } catch (error) {
    if (error instanceof ApiError) {
      next(error);
      return;
    }
    if (error instanceof jwt.JsonWebTokenError || error instanceof jwt.TokenExpiredError) {
      next(new ApiError(401, 'INVALID_TOKEN', 'The access token is invalid or expired.'));
      return;
    }
    next(error);
  }
}

export function requireRoles(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const auth = (req as AuthRequest).auth;
    if (!auth || !roles.includes(auth.role)) {
      next(new ApiError(403, 'FORBIDDEN', 'Your role cannot perform this action.'));
      return;
    }
    next();
  };
}

export function asyncRoute(
  handler: (req: AuthRequest, res: Response) => Promise<unknown>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(handler(req as AuthRequest, res)).catch(next);
  };
}
