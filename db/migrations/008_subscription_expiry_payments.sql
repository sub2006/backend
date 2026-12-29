ALTER TABLE subscriptions
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

UPDATE subscriptions
SET expires_at = updated_at + CASE cadence
  WHEN 'yearly' THEN interval '1 year'
  ELSE interval '1 month'
END
WHERE status = 'active' AND expires_at IS NULL;

CREATE TABLE IF NOT EXISTS subscription_payment_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  plan text NOT NULL CHECK (plan IN ('Starter', 'Business', 'Enterprise')),
  cadence text NOT NULL CHECK (cadence IN ('monthly', 'yearly')),
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  razorpay_link_id text NOT NULL UNIQUE,
  payment_id text,
  status text NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'paid', 'cancelled', 'failed', 'expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);

CREATE INDEX IF NOT EXISTS subscription_payment_links_store_created_idx
  ON subscription_payment_links (store_id, created_at DESC);
