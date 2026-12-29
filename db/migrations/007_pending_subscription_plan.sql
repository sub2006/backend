ALTER TABLE subscriptions
  ADD COLUMN IF NOT EXISTS pending_plan text
    CHECK (pending_plan IS NULL OR pending_plan IN ('Starter', 'Business', 'Enterprise')),
  ADD COLUMN IF NOT EXISTS pending_cadence text
    CHECK (pending_cadence IS NULL OR pending_cadence IN ('monthly', 'yearly'));
