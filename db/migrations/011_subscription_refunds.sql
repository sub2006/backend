CREATE TABLE IF NOT EXISTS subscription_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  payment_link_id uuid UNIQUE REFERENCES subscription_payment_links(id) ON DELETE SET NULL,
  payment_id text,
  refund_id text UNIQUE,
  idempotency_key text NOT NULL UNIQUE,
  original_amount_paise integer NOT NULL DEFAULT 0 CHECK (original_amount_paise >= 0),
  used_days integer NOT NULL DEFAULT 0 CHECK (used_days >= 0),
  remaining_days integer NOT NULL DEFAULT 0 CHECK (remaining_days >= 0),
  refund_amount_paise integer NOT NULL DEFAULT 0 CHECK (refund_amount_paise >= 0),
  fee_paise integer NOT NULL DEFAULT 0 CHECK (fee_paise >= 0),
  status text NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'pending', 'processed', 'failed', 'not_required')),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS subscription_refunds_store_created_idx
  ON subscription_refunds (store_id, created_at DESC);
