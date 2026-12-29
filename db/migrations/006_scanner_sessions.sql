CREATE TABLE scanner_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pairing_token_hash text UNIQUE,
  scanner_token_hash text UNIQUE,
  paired_at timestamptz,
  pairing_expires_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX scanner_sessions_owner_idx
  ON scanner_sessions (store_id, user_id, expires_at DESC);

CREATE TABLE scanner_scans (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES scanner_sessions(id) ON DELETE CASCADE,
  barcode text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX scanner_scans_session_id_idx
  ON scanner_scans (session_id, id);
