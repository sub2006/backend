import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, test } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgres://kyro:kyro_dev_password@localhost:5432/kyro_retail';
process.env.REDIS_URL ??= 'redis://localhost:6379';
process.env.JWT_SECRET ??= 'test-secret-that-is-long-enough-for-jwt-signing';
process.env.CORS_ORIGINS = 'http://localhost:5000';

const { app } = await import('./app.js');
const { createRefreshToken, hashInvite, normalizeLoginIdentifier } = await import('./auth.js');
const server = app.listen(0);
await once(server, 'listening');
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Test server did not start.');
const baseUrl = `http://127.0.0.1:${address.port}/api/v1`;

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

test('health endpoint responds without database credentials', async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { data: { status: 'ok' } });
});

test('login identifiers normalize emails and phone formats', () => {
  assert.deepEqual(normalizeLoginIdentifier(' User@Example.com '), {
    kind: 'email',
    value: 'user@example.com',
  });
  assert.deepEqual(normalizeLoginIdentifier('+91 98765-43210'), {
    kind: 'phone',
    values: ['919876543210', '9876543210'],
  });
  assert.equal(normalizeLoginIdentifier('not a login'), null);
});

test('refresh tokens are opaque and are stored as one-way hashes', () => {
  const first = createRefreshToken();
  const second = createRefreshToken();
  assert.notEqual(first, second);
  assert.equal(first.length, 64);
  assert.notEqual(hashInvite(first), first);
  assert.equal(hashInvite(first).length, 64);
});

test('refresh endpoint validates the request body', async () => {
  const response = await fetch(`${baseUrl}/auth/refresh`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: 'too-short' }),
  });
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error.code, 'VALIDATION_ERROR');
});

test('shop data endpoints require authentication', async () => {
  const response = await fetch(`${baseUrl}/products`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' },
  });
});

test('scanner pairing validates the one-time token shape', async () => {
  const response = await fetch(`${baseUrl}/scanner/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingToken: 'invalid' }),
  });
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error.code, 'VALIDATION_ERROR');
});

test('scanner barcode submission requires its scoped token', async () => {
  const response = await fetch(
    `${baseUrl}/scanner/sessions/00000000-0000-4000-8000-000000000000/scans`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ barcode: '0123456789012' }),
    },
  );
  assert.equal(response.status, 401);
  const payload = await response.json();
  assert.equal(payload.error.code, 'SCANNER_AUTH_REQUIRED');
});

test('product image changes require authentication', async () => {
  const id = '00000000-0000-4000-8000-000000000000';
  const requests = [
    fetch(`${baseUrl}/products/${id}/image`, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    }),
    fetch(`${baseUrl}/products/${id}/image`, { method: 'DELETE' }),
    fetch(`${baseUrl}/store/logo`),
    fetch(`${baseUrl}/store/logo`, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    }),
    fetch(`${baseUrl}/store/logo`, { method: 'DELETE' }),
  ];
  for (const response of await Promise.all(requests)) {
    assert.equal(response.status, 401);
  }
});

test('store backup export requires authentication', async () => {
  const response = await fetch(`${baseUrl}/backups/export`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' },
  });
});

test('backup history and management endpoints require authentication', async () => {
  const requests: Array<[string, string, string?]> = [
    ['GET', '/backups'],
    ['GET', '/backups/export.csv'],
    ['GET', '/backups/settings'],
    ['POST', '/backups'],
    ['PUT', '/backups/settings'],
    ['GET', '/backups/00000000-0000-4000-8000-000000000000/download'],
    ['DELETE', '/backups/00000000-0000-4000-8000-000000000000'],
    ['POST', '/backups/00000000-0000-4000-8000-000000000000/restore'],
  ];
  for (const [method, path] of requests) {
    const response = await fetch(`${baseUrl}${path}`, { method });
    assert.equal(response.status, 401, `${method} ${path} should require a token`);
  }
});

test('new store registration requires a store name', async () => {
  const response = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      fullName: 'Test User',
      email: 'test@example.com',
      phone: '+911234567890',
      password: 'a-valid-test-password',
    }),
  });
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error.code, 'VALIDATION_ERROR');
  assert.match(payload.error.message, /storeName/);
});

test('browser origins are restricted when configured', async () => {
  const flutterWebResponse = await fetch(`${baseUrl}/health`, {
    headers: { origin: 'http://localhost:53127' },
  });
  assert.equal(flutterWebResponse.status, 200);
  assert.equal(
    flutterWebResponse.headers.get('access-control-allow-origin'),
    'http://localhost:53127',
  );

  const response = await fetch(`${baseUrl}/health`, {
    headers: { origin: 'https://untrusted.example' },
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    error: { code: 'ORIGIN_NOT_ALLOWED', message: 'This application origin is not allowed.' },
  });
});
