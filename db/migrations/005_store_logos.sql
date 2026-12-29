CREATE TABLE IF NOT EXISTS store_logos (
  store_id uuid PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  content_type text NOT NULL
    CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  image_data bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER store_logos_bump_store_version
AFTER INSERT OR UPDATE OR DELETE ON store_logos
FOR EACH ROW EXECUTE FUNCTION bump_store_data_version();
