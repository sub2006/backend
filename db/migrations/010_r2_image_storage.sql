ALTER TABLE product_images
  ALTER COLUMN image_data DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS image_url text,
  ADD COLUMN IF NOT EXISTS object_key text;

ALTER TABLE store_logos
  ALTER COLUMN image_data DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS image_url text,
  ADD COLUMN IF NOT EXISTS object_key text;
