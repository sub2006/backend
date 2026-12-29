CREATE TABLE IF NOT EXISTS platform_settings (
  id smallint PRIMARY KEY CHECK (id = 1),
  free_trial_days integer NOT NULL DEFAULT 14 CHECK (free_trial_days BETWEEN 0 AND 3650),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL
);

INSERT INTO platform_settings (id,free_trial_days)
VALUES (1,14)
ON CONFLICT (id) DO NOTHING;

UPDATE subscriptions sub
SET expires_at = stores.created_at + make_interval(days => settings.free_trial_days)
FROM stores,platform_settings settings
WHERE settings.id = 1 AND stores.id = sub.store_id
  AND sub.status = 'trial' AND sub.expires_at IS NULL;

CREATE INDEX IF NOT EXISTS subscriptions_trial_expiry_idx
  ON subscriptions (expires_at) WHERE status = 'trial';
