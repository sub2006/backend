CREATE TABLE IF NOT EXISTS backup_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  backup_type text NOT NULL CHECK (backup_type IN ('Manual', 'Automatic', 'Pre-restore')),
  snapshot jsonb NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS backup_snapshots_store_created_idx
  ON backup_snapshots (store_id, created_at DESC);

INSERT INTO store_settings (store_id, section, settings)
SELECT id, 'backup', '{"autoEnabled":true,"frequency":"Daily"}'::jsonb
FROM stores
ON CONFLICT (store_id, section) DO NOTHING;
