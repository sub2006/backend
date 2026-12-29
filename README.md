# Kyro Retail API

TypeScript/Express API backed by PostgreSQL and Redis. All business records are scoped to a store; access tokens carry the selected store and membership is rechecked on each request.

## Run locally

1. Copy `.env.example` to `.env` (PowerShell: `Copy-Item .env.example .env`). Dotenv loads `.env`, not `.env.example`. Replace `JWT_SECRET` with a random secret of at least 32 characters.
2. From this directory, start PostgreSQL and Redis with `docker compose up -d`.
3. Run `npm install`, `npm run migrate`, and `npm run dev`.
4. Check `http://localhost:3000/api/v1/ready`.

## Run with Docker Compose

1. Copy `.env.example` to `.env` and replace `JWT_SECRET` with a random secret of at least 32 characters.
2. Start PostgreSQL and Redis with `docker compose up -d postgres redis`.
3. Build the API image with `docker compose build backend`.
4. Apply database migrations once with `docker compose run --rm --no-deps backend node dist/migrate.js`.
5. Start the API with `docker compose up -d backend` and check `http://localhost:3000/api/v1/ready`.

The API image uses a non-root runtime user and does not include `.env` files. Compose passes secrets at runtime. The Compose PostgreSQL credentials are for local development only; use managed PostgreSQL and Redis credentials for production.

For Flutter, use `flutter run --dart-define=API_BASE_URL=http://10.0.2.2:3000/api/v1` on the Android emulator. For Flutter web or desktop, use `http://localhost:3000/api/v1`. Add the running app origin to `CORS_ORIGINS` when it is not already listed.

The local database is persisted in the `kyro-postgres-data` Docker volume. Never use the example credentials or a development JWT secret in production.

## Layerbase

To use Layerbase from your local backend:

1. Copy the PostgreSQL connection URI from Layerbase and set `DATABASE_URL` in `backend/.env`. Use the Layerbase SSL URI as provided (commonly `?sslmode=require`).
2. Copy the Redis connection URI and set `REDIS_URL` in `backend/.env`. Keep the `rediss://` scheme if Layerbase provides a TLS URL; the API automatically sends the URL hostname as TLS SNI.
3. From this directory, run `npm run migrate` once, then `npm run dev`.

The checked-in `.env.example` contains local Docker values only; replace the two URLs for Layerbase. For deployment, configure these variables as backend-host secrets/environment variables instead of putting credentials in Flutter or source control. Also set `NODE_ENV=production`, a unique `JWT_SECRET` of at least 32 characters, and `CORS_ORIGINS` for the deployed app.

Cloudflare R2 is supported for product images and store logos. Set the R2 environment values below to enable it; existing PostgreSQL image data can be moved with the image migration command.

## API areas

- Authentication, owner registration, and one-time staff invite codes
- Store profile, product CRUD and image uploads, stock adjustments and movement history
- Customers and transactional POS/Smart Khata orders
- Dashboard summary, sales reporting, and CSV export
- Store-scoped settings, staff membership, subscription plan selection, notification listing, and JSON data export
- Store-scoped manual and scheduled PostgreSQL snapshots with download, deletion, and owner-only restore
- Allowlisted super-admin APIs for the default free-trial duration and store subscription status

Login and registration return a 12-hour access token and a rotating 30-day refresh token. The app refreshes access tokens automatically after an authorization failure. Refresh tokens are stored as hashes and can be revoked at sign-out. All authenticated routes require `Authorization: Bearer <access-token>`. API JSON responses use `{ "data": ... }`; CSV exports and `/backups/export` return downloadable raw data. Errors use `{ "error": { "code": ..., "message": ... } }`.

Run `npm run migrate` after upgrading to create the refresh-token, product-image, store-logo, pending-plan, subscription payment, and platform trial settings schema for existing databases.

Backup routes provide history and preferences (`GET /backups`, `GET/PUT /backups/settings`), manual creation (`POST /backups`), per-snapshot download/delete, CSV export, and owner-only restore. Restore makes a pre-restore snapshot first. Automatic snapshots retain the latest 30 scheduled copies per store.

## Important integration boundaries

- The API records user-entered cash payments. UPI/card/other methods remain pending until an operator marks the order complete; no payment gateway is connected.
- Subscription checkout uses Razorpay Payment Links. The API creates the link, verifies the paid link against Razorpay, and only then activates the plan. Active monthly/yearly plans receive a one-month/one-year expiry. New stores start with a 14-day free trial by default; protected API routes allow an unexpired trial or paid plan and reject expired subscriptions with HTTP 402.
- Staff invite codes are returned for manual sharing; invitees must register with the invited email and code. Email delivery is not configured.
- Backups are stored as JSON snapshots in the same PostgreSQL database. Automatic backups run from the API process on the selected daily, weekly, or monthly interval; run `npm run migrate` after updating to add the backup table. These snapshots are not independent off-site backups—configure managed PostgreSQL backups or external object storage for disaster recovery.
- Product image and store-logo uploads accept JPEG, PNG, and WebP up to 5 MB. When R2 is configured, the API uploads image bytes to R2 and stores the public URL and object key in PostgreSQL. Configure `R2_PUBLIC_BASE_URL` to a Cloudflare custom domain with Cloudflare CDN enabled. Without R2 credentials, the API keeps the current PostgreSQL image-storage fallback.
- Redis caches product, customer, order, dashboard and sales-report reads. PostgreSQL triggers advance a store data version on writes, so reads use a new cache namespace after a write; cache entries expire automatically. If Redis is unavailable, the API serves these reads directly from PostgreSQL instead of failing the request.
- Set `SUPERADMIN_EMAILS` on the backend to a comma-separated list of existing account email addresses. Those accounts use their normal sign-in token to call `GET /api/v1/super-admin/settings`, `PUT /api/v1/super-admin/settings` with `{ "freeTrialDays": 14 }`, and `GET /api/v1/super-admin/stores`. The duration applies to stores registered after the change; it does not silently extend trials already in progress. Keep this environment variable server-side and use only accounts you control.

## Razorpay subscription payments

## Cloudflare R2 image storage

1. Create an R2 bucket and an API token with read/write access to that bucket.
2. Set `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, and `R2_PUBLIC_BASE_URL` in the backend environment. Point the public base URL at the bucket's custom domain so Cloudflare can cache and deliver images.
3. Run `npm run migrate` to add URL and object-key columns. Run `npm run migrate:images` once to copy existing PostgreSQL image blobs to R2. New uploads then go directly to R2; PostgreSQL keeps image URLs and object keys.

## WhatsApp order alerts

Order alerts use the Meta WhatsApp Cloud API and go to the phone number saved in the store profile. The API sends only when both the `WhatsApp Alerts` channel and the `New Orders` event are enabled in Notification Settings.

1. In Meta Business/WhatsApp Manager, set up a WhatsApp Business Platform phone number and a message template with one body placeholder, for example: `Kyro Retail update: {{1}}`.
2. Wait for Meta to approve the template, then set `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, and `WHATSAPP_TEMPLATE_NAME` in the backend environment. Set `WHATSAPP_TEMPLATE_LANGUAGE` to the template's language code if it is not `en_US`.
3. Restart the backend and enable WhatsApp Alerts plus New Orders in the store's Notification Settings.

The app sends template messages through Meta's `/PHONE_NUMBER_ID/messages` endpoint. Keep the access token on the backend only. WhatsApp delivery requires a valid store phone number and an approved template matching the configured name and language.


1. Copy `.env.example` to `.env` and set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` from Razorpay. Start with test-mode API keys.
2. In Razorpay Dashboard, add the webhook URL `https://<your-api-host>/api/v1/webhooks/razorpay`, use the same webhook secret, and subscribe to `payment_link.paid`, `refund.processed`, `refund.failed`, and `refund.reversed`.
3. Run `npm run migrate` before starting the API. The Flutter app opens the hosted Razorpay checkout and offers **Check payment status** when the customer returns. Webhook delivery and the server-side Payment Link fetch both verify payment before activation.
4. Switch to live API keys only after test payments and webhook delivery have been verified. Keep every Razorpay secret on the backend.

## Subscription billing history and cancellation refunds

The billing page reads payment history from `GET /api/v1/subscription/history`. Cancelling an active paid plan prorates the remaining current billing period, deducts a 10% cancellation fee from that prorated amount, then requests a partial refund from Razorpay. The API stores the refund request and status so the page can show pending, processed, failed, or not-required. Refund requests require the original payment ID and available Razorpay merchant balance; a failed request leaves the subscription active so the owner can retry. Run `npm run migrate` after deploying to create the refund history table.

For production, use managed PostgreSQL and Redis, object storage for images, strict CORS origins, TLS, a strong secret, and automated external backups. Set `TRUST_PROXY_HOPS` to the exact number of trusted reverse proxies; leave it at `0` when clients connect directly. The default PostgreSQL pool is 10 connections per API process, so size the total across all replicas below the database connection limit. Redis is required at startup in production and shares API rate limits across replicas (600 requests per minute per IP; auth is limited to 30 per 15 minutes). Put the service behind a WAF/CDN for volumetric DDoS protection.

Run `npm run migrate` to add the customer and order lookup indexes before deploying this version. The current product and customer list endpoints still return complete lists, so paginate those endpoints and load-test the real database and deployment before claiming support for a million records or customers.
#   k y r o t e c h r e t a i l  
 #   k y r o t e c h r e t a i l  
 #   k y r o t e c h r e t a i l  
 #   k y r o t e c h r e t a i l  
 